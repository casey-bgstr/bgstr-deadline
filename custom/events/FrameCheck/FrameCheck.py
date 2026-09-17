###############################################################################
# FrameCheck.py
#
# Deadline OnJobFinished event plugin.
#
# Verifies After Effects Multi-Machine Render (MMR) image sequence jobs after
# the whole job completes. Only jobs using the AfterEffects plugin with
# MultiMachineMode set are checked - everything else is ignored.
#
# Any expected frame that is missing, undersized, or structurally damaged (an
# EXR whose scanline offset table was never written, a truncated file, a PNG or
# JPEG missing its end marker) is deleted and the job requeued, so the next MMR
# pass re-renders exactly those holes via AE's skip-existing-files mechanism.
#
# Necessary because the AfterEffects plugin skips all output validation in MMR
# mode, and because a requeue alone cannot heal a claimed-but-corrupt frame:
# skip-existing sees the orphaned file and skips it forever.
#
# Author:  BGSTR Pipeline
# Version: 1.1
###############################################################################
from __future__ import absolute_import

import os
import struct
import sys
import time
import traceback

from Deadline.Events import DeadlineEventListener
from Deadline.Scripting import RepositoryUtils, FrameUtils, PathUtils


def GetDeadlineEventListener():
    return FrameCheckListener()


def CleanupDeadlineEventListener( eventListener ):
    eventListener.Cleanup()


class FrameCheckListener( DeadlineEventListener ):

    # ExtraInfo keys written onto the job to bound the heal loop.
    PASSES_KEY = "FrameCheckPasses"
    STATUS_KEY = "FrameCheckStatus"

    # Cap the number of frame numbers listed in a report, to keep it readable.
    MAX_REPORTED_FRAMES = 50

    def __init__( self ):
        if sys.version_info.major == 3:
            super().__init__()

        # The only callback this plugin cannot work without.
        self.OnJobFinishedCallback += self.OnJobFinished

        # The state reset hooks are a convenience - they clear the capped mark
        # when somebody retries a job by hand. If any of them is unavailable,
        # frame checking must still load, so a failure here is logged and
        # swallowed rather than taking the whole listener down with it.
        self.optionalCallbacks = []

        for ( name, handler ) in (
            ( "OnJobSubmittedCallback", self.OnJobSubmitted ),
            ( "OnJobRequeuedCallback", self.OnJobRequeued ),
            ( "OnJobResumedCallback", self.OnJobResumed ) ):
            try:
                setattr( self, name, getattr( self, name ) + handler )
                self.optionalCallbacks.append( name )
            except:
                pass

    def Cleanup( self ):
        del self.OnJobFinishedCallback

        for name in self.optionalCallbacks:
            try:
                delattr( self, name )
            except:
                pass

    ## ── State reset hooks ────────────────────────────────────────────────────
    # A capped job is skipped by OnJobFinished so the cap's own requeue cannot
    # re-enter this plugin. These hooks clear that mark whenever a person
    # deliberately gives the job another go, so it gets a fresh check.

    def ClearCheckState( self, job, reason ):
        try:
            job.SetJobExtraInfoKeyValue( self.PASSES_KEY, "0" )
            job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "" )
            RepositoryUtils.SaveJob( job )
            self.LogInfo( "FrameCheck: cleared previous check state on \"%s\" (%s) - it will be checked again when it finishes" % ( job.JobName, reason ) )
        except:
            self.LogWarning( "FrameCheck: failed to clear check state:\n%s" % traceback.format_exc() )

    ## Monitor's Resubmit copies ExtraInfo, so a brand new job can arrive
    # already carrying the previous job's check state.
    def OnJobSubmitted( self, job ):
        try:
            if job.JobPlugin != "AfterEffects":
                return
            if not self.GetExtraInfoValue( job, self.STATUS_KEY ) and self.GetExtraInfoValue( job, self.PASSES_KEY ) in ( "", "0" ):
                return
            self.ClearCheckState( job, "new submission" )
        except:
            self.LogWarning( "FrameCheck: error in OnJobSubmitted:\n%s" % traceback.format_exc() )

    def OnJobRequeued( self, job ):
        self.ResetIfCapped( job, "requeued by hand" )

    def OnJobResumed( self, job ):
        self.ResetIfCapped( job, "resumed by hand" )

    ## Only a job left in the finished "Capped" state is reset. The plugin's own
    # requeues happen while the status is "Healing" or "Capping", so they are
    # ignored here and the loop guard stays intact.
    def ResetIfCapped( self, job, reason ):
        try:
            if job.JobPlugin != "AfterEffects":
                return
            if self.GetExtraInfoValue( job, self.STATUS_KEY ) != "Capped":
                return
            self.ClearCheckState( job, reason )
        except:
            self.LogWarning( "FrameCheck: error resetting check state:\n%s" % traceback.format_exc() )

    ## ── Helpers ──────────────────────────────────────────────────────────────

    def GetPluginInfoValue( self, job, key ):
        try:
            value = job.GetJobPluginInfoKeyValue( key )
        except:
            return ""
        return value if value else ""

    def GetExtraInfoValue( self, job, key ):
        try:
            value = job.GetJobExtraInfoKeyValue( key )
        except:
            return ""
        return value if value else ""

    def IsAbsolutePath( self, path ):
        # os.path.isabs() is platform-specific, and the event host may be a
        # different OS than the Workers that wrote the paths onto the job.
        if not path:
            return False
        if path.startswith( "\\\\" ) or path.startswith( "//" ):
            return True
        if path.startswith( "/" ):
            return True
        if len( path ) > 1 and path[1] == ":":
            return True
        return False

    ## Combines the job's output directory/filename lists into full paths.
    # The AE submitter writes OutputFilename0..n as full paths with no matching
    # OutputDirectory entry, so the filename is used as-is when it is absolute.
    def BuildOutputPaths( self, job ):
        outputPaths = []

        outputDirs = list( job.JobOutputDirectories ) if job.JobOutputDirectories else []
        outputFiles = list( job.JobOutputFileNames ) if job.JobOutputFileNames else []

        for i in range( len( outputFiles ) ):
            outputFile = outputFiles[i]
            if not outputFile:
                continue

            if not self.IsAbsolutePath( outputFile ):
                if i < len( outputDirs ) and outputDirs[i]:
                    outputFile = os.path.join( outputDirs[i], outputFile )
                else:
                    self.LogWarning( "FrameCheck: skipping output %d, no directory to resolve \"%s\"" % ( i, outputFile ) )
                    continue

            outputFile = RepositoryUtils.CheckPathMapping( outputFile )
            outputFile = PathUtils.ToPlatformIndependentPath( outputFile )
            outputPaths.append( outputFile )

        return outputPaths

    ## Scans the output folder once and returns { frameNumber: fullPath } for
    # every file matching the padded filename pattern. One directory read is
    # cheaper than a stat per expected frame, and it lets the real on-disk
    # numbering be discovered rather than assumed.
    ## Scans the output folder once and returns { frameNumber: ( path, size ) }.
    # Sizes come from the directory enumeration itself rather than a stat per
    # frame - on Windows the size is already in the listing, so this removes one
    # network round trip for every frame in the sequence.
    def ScanExistingFrames( self, outputFile ):
        outputDir = os.path.dirname( outputFile )
        fileName = os.path.basename( outputFile )

        padStart = fileName.find( "#" )
        padEnd = fileName.rfind( "#" ) + 1
        prefix = fileName[:padStart]
        suffix = fileName[padEnd:]

        found = {}

        try:
            entries = list( os.scandir( outputDir ) )
            useScandir = True
        except:
            entries = os.listdir( outputDir )
            useScandir = False

        for entry in entries:
            name = entry.name if useScandir else entry

            if not name.startswith( prefix ) or not name.endswith( suffix ):
                continue

            digits = name[ len( prefix ) : len( name ) - len( suffix ) ] if suffix else name[ len( prefix ): ]
            if not digits or not digits.isdigit():
                continue

            framePath = os.path.join( outputDir, name )

            try:
                frameSize = entry.stat().st_size if useScandir else os.path.getsize( framePath )
            except:
                continue

            found[ int( digits ) ] = ( framePath, frameSize )

        return found

    ## Works out what number the sequence on disk actually starts at.
    # The AE Output Module has its own "Starting #" which is independent of the
    # comp's frame numbering, so a comp running 965-1631 is commonly written to
    # disk as 0000-0666. The frame COUNT from the MMR range is reliable; the
    # base is not, so it is detected. The max anchor covers a sequence missing
    # frames at the head, the min anchor covers one missing frames at the tail.
    def DetectBaseFrame( self, found, mmrStartFrame, frameCount ):
        if not found:
            return None

        candidates = []
        for candidate in ( mmrStartFrame, min( found ), max( found ) - frameCount + 1, 0 ):
            if candidate >= 0 and candidate not in candidates:
                candidates.append( candidate )

        # Lowest base first, so a tie resolves in favour of frames missing at
        # the head rather than phantom frames past the end.
        candidates.sort()

        bestBase = None
        bestScore = -1

        for base in candidates:
            score = 0
            for offset in range( frameCount ):
                if ( base + offset ) in found:
                    score += 1
            if score > bestScore:
                bestScore = score
                bestBase = base

        if bestScore <= 0:
            return None

        return bestBase

    # Scanlines per compression block, indexed by the EXR compression id.
    EXR_ROWS_PER_BLOCK = { 0: 1, 1: 1, 2: 1, 3: 16, 4: 32, 5: 16, 6: 32, 7: 32, 8: 32, 9: 256 }

    EXR_MAGIC = 20000630

    # Header plus offset table read in one go. A 4K AE header is well under 1 KB,
    # so this is one network read rather than one per attribute.
    EXR_HEAD_BYTES = 32768

    def ReadNullString( self, buffer, pos ):
        end = buffer.find( b"\x00", pos )
        if end < 0:
            return ( None, pos )
        return ( buffer[ pos:end ].decode( "latin-1" ), end + 1 )

    ## Validates an EXR's scanline offset table against the file on disk.
    # A render killed part way through leaves real pixel data behind an offset
    # table that was never filled in, so the file has a valid magic number, a
    # valid header and a plausible size while being unreadable. Reading the
    # header and table costs well under a kilobyte and needs no decode.
    # Returns None when the file looks sound, or a reason string when it does not.
    def CheckExrFile( self, framePath, fileSize ):
        fileHandle = open( framePath, "rb" )
        try:
            buffer = fileHandle.read( self.EXR_HEAD_BYTES )
            if len( buffer ) < 8:
                return "file is too small to be an EXR"

            ( magic, version ) = struct.unpack( "<II", buffer[:8] )
            if magic != self.EXR_MAGIC:
                return "does not start with the EXR magic number"

            # Tiled, deep and multi-part files lay their offset tables out
            # differently. Rather than guess, only the header is checked.
            flags = version >> 8
            if flags & 0x02 or flags & 0x08 or flags & 0x10:
                return None

            attributes = {}
            pos = 8

            while True:
                ( name, pos ) = self.ReadNullString( buffer, pos )
                if name is None:
                    return None
                if name == "":
                    break

                ( attrType, pos ) = self.ReadNullString( buffer, pos )
                if attrType is None or pos + 4 > len( buffer ):
                    return None

                ( attrSize, ) = struct.unpack( "<I", buffer[ pos:pos + 4 ] )
                pos += 4
                if pos + attrSize > len( buffer ):
                    # Header is larger than the buffer - unusual, and not worth
                    # condemning a frame over.
                    return None

                attributes[ name ] = buffer[ pos:pos + attrSize ]
                pos += attrSize

            if "dataWindow" not in attributes or "compression" not in attributes:
                return "header is missing dataWindow or compression"

            ( xMin, yMin, xMax, yMax ) = struct.unpack( "<4i", attributes["dataWindow"][:16] )
            height = yMax - yMin + 1
            compression = ord( attributes["compression"][:1] )
            rowsPerBlock = self.EXR_ROWS_PER_BLOCK.get( compression )

            if rowsPerBlock is None or height <= 0:
                return None

            blockCount = ( height + rowsPerBlock - 1 ) // rowsPerBlock
            if pos + 8 * blockCount > len( buffer ):
                return None

            offsets = struct.unpack( "<%dQ" % blockCount, buffer[ pos:pos + 8 * blockCount ] )

            for i in range( blockCount ):
                # Offset 0 is never valid - the header occupies the start of the
                # file - so a zero means that block was never indexed.
                if offsets[i] == 0:
                    return "scanline offset table was never written (block %d of %d) - the render did not finish this frame" % ( i + 1, blockCount )
                if offsets[i] >= fileSize:
                    return "scanline offset %d of %d points past the end of the file" % ( i + 1, blockCount )

            # Offsets are not checked for order - a threaded writer legitimately
            # writes blocks out of sequence - but the last one must fit.
            lastOffset = offsets[ blockCount - 1 ]

            if lastOffset + 8 <= len( buffer ):
                blockHead = buffer[ lastOffset:lastOffset + 8 ]
            else:
                fileHandle.seek( lastOffset )
                blockHead = fileHandle.read( 8 )

            if len( blockHead ) < 8:
                return "last scanline block is unreadable"

            ( blockY, blockSize ) = struct.unpack( "<ii", blockHead )
            if blockSize < 0 or lastOffset + 8 + blockSize > fileSize:
                return "last scanline block runs past the end of the file"
        finally:
            fileHandle.close()

        return None

    ## Confirms a file ends with the marker its format requires.
    def CheckTrailer( self, framePath, marker, reason ):
        fileHandle = open( framePath, "rb" )
        try:
            fileHandle.seek( -len( marker ), 2 )
            if fileHandle.read( len( marker ) ) != marker:
                return reason
        finally:
            fileHandle.close()
        return None

    ## Returns None if the frame looks structurally sound, or a reason string.
    def CheckFrameIntegrity( self, framePath, fileSize ):
        extension = os.path.splitext( framePath )[1].lower()

        try:
            if extension == ".exr":
                return self.CheckExrFile( framePath, fileSize )
            if extension == ".png":
                return self.CheckTrailer( framePath, b"IEND\xae\x42\x60\x82", "PNG is missing its end marker" )
            if extension in ( ".jpg", ".jpeg" ):
                return self.CheckTrailer( framePath, b"\xff\xd9", "JPEG is missing its end marker" )
        except:
            return "could not be read"

        return None

    ## Runs the integrity check across several threads. The cost per frame is
    # almost entirely waiting on the network, not work, so overlapping the waits
    # is what makes a long sequence practical to verify.
    def CheckFramesInParallel( self, candidates, threadCount ):
        results = {}

        if threadCount <= 1 or len( candidates ) < 2:
            for ( frame, framePath, frameSize ) in candidates:
                results[ frame ] = self.CheckFrameIntegrity( framePath, frameSize )
            return results

        try:
            from concurrent.futures import ThreadPoolExecutor
        except:
            for ( frame, framePath, frameSize ) in candidates:
                results[ frame ] = self.CheckFrameIntegrity( framePath, frameSize )
            return results

        executor = ThreadPoolExecutor( max_workers=threadCount )
        try:
            futures = {}
            for ( frame, framePath, frameSize ) in candidates:
                futures[ executor.submit( self.CheckFrameIntegrity, framePath, frameSize ) ] = frame

            for future in futures:
                try:
                    results[ futures[ future ] ] = future.result()
                except:
                    # Fail loud, not clean - an unreadable frame is a finding.
                    results[ futures[ future ] ] = "could not be checked"
        finally:
            executor.shutdown()

        return results

    ## Returns ( missingFrames, badPaths, verifiedCount ) for one output.
    def ClassifyFrames( self, found, baseFrame, frameCount, thresholdInBytes, checkIntegrity, threadCount, outlierPercent ):
        missingFrames = []
        badPaths = []
        candidates = []

        for offset in range( frameCount ):
            frame = baseFrame + offset

            if frame not in found:
                missingFrames.append( frame )
                continue

            ( framePath, frameSize ) = found[ frame ]

            if frameSize < thresholdInBytes:
                badPaths.append( ( frame, framePath, "under %d bytes" % thresholdInBytes ) )
                continue

            candidates.append( ( frame, framePath, frameSize ) )

        # A frame far smaller than its neighbours is suspect even when its
        # structure is intact - a half-empty render still writes a valid file.
        outliers = self.FindSizeOutliers( candidates, outlierPercent )

        results = {}
        if checkIntegrity:
            results = self.CheckFramesInParallel( candidates, threadCount )

        verifiedCount = 0
        for ( frame, framePath, frameSize ) in candidates:
            reason = results.get( frame )

            if not reason and frame in outliers:
                reason = outliers[ frame ]

            if reason:
                badPaths.append( ( frame, framePath, reason ) )
            else:
                verifiedCount += 1

        return ( missingFrames, badPaths, verifiedCount )

    ## Flags frames whose size falls well below nearby frames. Sizes come from
    # the directory scan, so this costs no extra reading. A rolling window is
    # used rather than a whole-sequence average so that gradual changes in the
    # image do not skew the comparison.
    def FindSizeOutliers( self, candidates, outlierPercent ):
        outliers = {}

        if outlierPercent <= 0 or len( candidates ) < 5:
            return outliers

        sizes = [ frameSize for ( frame, framePath, frameSize ) in candidates ]
        window = 20

        for i in range( len( candidates ) ):
            low = max( 0, i - window )
            high = min( len( sizes ), i + window + 1 )

            neighbours = sizes[ low:i ] + sizes[ i + 1:high ]
            if not neighbours:
                continue

            ordered = sorted( neighbours )
            median = ordered[ len( ordered ) // 2 ]
            if median <= 0:
                continue

            percent = ( sizes[i] * 100 ) // median
            if percent < outlierPercent:
                ( frame, framePath, frameSize ) = candidates[i]
                outliers[ frame ] = "is %d%% the size of nearby frames (%d bytes against a median of %d)" % (
                    percent, frameSize, median )

        return outliers

    ## Finds every job that lists the given job as a dependency and has already
    # been released by the pending job scan. Jobs still in the Pending state are
    # ignored - they are already waiting and will re-evaluate on their own.
    def GetReleasedDependents( self, jobId ):
        dependents = []

        try:
            jobs = RepositoryUtils.GetJobsInState( ( "Active", "Completed", "Failed", "Suspended" ) )
        except:
            self.LogWarning( "FrameCheck: GetJobsInState failed, falling back to a full job scan" )
            jobs = RepositoryUtils.GetJobs( True )

        for otherJob in jobs:
            if otherJob.JobId == jobId:
                continue
            if otherJob.JobStatus == "Pending":
                continue

            dependencies = otherJob.JobDependencies
            if not dependencies:
                continue

            for dependency in dependencies:
                if dependency.JobID == jobId:
                    dependents.append( otherJob )
                    break

        return dependents

    ## Requeues and re-pends released dependents so they wait for the healed
    # sequence. Requeue alone is not enough - a requeued job goes straight back
    # into the queue and would encode the broken sequence again. Pending the job
    # hands it back to the pending job scan, which releases it only once this
    # job has completed again.
    def HoldDependents( self, job, reason ):
        heldCount = 0

        try:
            dependents = self.GetReleasedDependents( job.JobId )
        except:
            self.LogWarning( "FrameCheck: failed to look up dependent jobs:\n%s" % traceback.format_exc() )
            return 0

        for dependent in dependents:
            try:
                RepositoryUtils.RequeueJob( dependent )
                RepositoryUtils.PendJob( dependent )
                RepositoryUtils.AddJobHistoryEntry( dependent.JobId,
                    "Requeued and pended by FrameCheck: dependency \"%s\" %s" % ( job.JobName, reason ) )
                heldCount += 1
                self.LogInfo( "FrameCheck: held dependent job \"%s\" (%s)" % ( dependent.JobName, dependent.JobId ) )
            except:
                self.LogWarning( "FrameCheck: failed to hold dependent job \"%s\":\n%s" % ( dependent.JobId, traceback.format_exc() ) )

        return heldCount

    def FormatFrameList( self, frames ):
        frames = sorted( frames )
        if len( frames ) <= self.MAX_REPORTED_FRAMES:
            return ", ".join( [ str( f ) for f in frames ] )

        shown = ", ".join( [ str( f ) for f in frames[:self.MAX_REPORTED_FRAMES] ] )
        return "%s ... (+%d more)" % ( shown, len( frames ) - self.MAX_REPORTED_FRAMES )

    ## ── Event ────────────────────────────────────────────────────────────────

    def OnJobFinished( self, job ):
        try:
            # Fast filter first - this event fires for every finished job on the
            # farm, so reject non-MMR-AE jobs before doing any I/O.
            if job.JobPlugin != "AfterEffects":
                return

            if self.GetPluginInfoValue( job, "MultiMachineMode" ).lower() != "true":
                return

            self.LogInfo( "FrameCheck: checking job \"%s\" (%s)" % ( job.JobName, job.JobId ) )

            # ── Frame range ──────────────────────────────────────────────────
            # The task list is Frames=1-taskCount (dummy tasks) and is useless
            # for validation. The MMR keys hold the real display frame numbers.
            try:
                startFrame = int( self.GetPluginInfoValue( job, "MultiMachineStartFrame" ) )
                endFrame = int( self.GetPluginInfoValue( job, "MultiMachineEndFrame" ) )
            except:
                self.LogWarning( "FrameCheck: MultiMachineStartFrame/EndFrame missing or invalid, skipping job" )
                return

            if startFrame < 0 or endFrame < 0 or endFrame < startFrame:
                self.LogWarning( "FrameCheck: frame range %d-%d is not valid, skipping job" % ( startFrame, endFrame ) )
                return

            # ── Config ───────────────────────────────────────────────────────
            sizeThresholdKB = self.GetIntegerConfigEntryWithDefault( "SizeThresholdKB", 1 )
            maxHealPasses = self.GetIntegerConfigEntryWithDefault( "MaxHealPasses", 3 )
            thresholdInBytes = sizeThresholdKB * 1024
            checkIntegrity = self.GetBooleanConfigEntryWithDefault( "CheckFileIntegrity", True )
            threadCount = self.GetIntegerConfigEntryWithDefault( "CheckThreads", 16 )
            outlierPercent = self.GetIntegerConfigEntryWithDefault( "SizeOutlierPercent", 0 )

            # ── Loop guard (read) ────────────────────────────────────────────
            try:
                passes = int( self.GetExtraInfoValue( job, self.PASSES_KEY ) )
            except:
                passes = 0

            healStatus = self.GetExtraInfoValue( job, self.STATUS_KEY )

            # Already capped and reported - never touch the job again, or the
            # requeue/suspend below could re-enter this event indefinitely.
            if healStatus == "Capped":
                self.LogInfo( "FrameCheck: job already capped at %d passes, taking no action" % passes )
                return

            self.LogInfo( "FrameCheck: settings - size threshold %d KB, file integrity checking %s, size outliers under %d%% of neighbours, %d thread(s), max %d pass(es)" % (
                sizeThresholdKB, "ON" if checkIntegrity else "OFF", outlierPercent, threadCount, maxHealPasses ) )

            # ── Validate every output module ─────────────────────────────────
            checkStarted = time.time()
            missingFrames = []
            badPaths = []
            verifiedCount = 0
            sequenceCount = 0
            unreadableCount = 0

            for outputFile in self.BuildOutputPaths( job ):
                if "#" not in outputFile:
                    self.LogInfo( "FrameCheck: skipping non-sequence output \"%s\"" % outputFile )
                    continue

                # If the output folder itself cannot be read, this is a path
                # mapping or drive access problem on the event host, not a bad
                # render. Acting on it would condemn a perfectly good sequence.
                outputDir = os.path.dirname( outputFile )
                if not os.path.isdir( outputDir ):
                    self.LogWarning( "FrameCheck: cannot read output directory \"%s\" - check Repository Options > Mapped Paths, and that this machine has the drive mapped for the account the service runs as" % outputDir )
                    unreadableCount += 1
                    continue

                sequenceCount += 1
                frameCount = endFrame - startFrame + 1

                found = self.ScanExistingFrames( outputFile )
                baseFrame = self.DetectBaseFrame( found, startFrame, frameCount )

                if baseFrame is None:
                    self.LogWarning( "FrameCheck: no frames at all match \"%s\" - refusing to act, this is a path or naming problem rather than a bad render" % os.path.basename( outputFile ) )
                    unreadableCount += 1
                    sequenceCount -= 1
                    continue

                if baseFrame != startFrame:
                    self.LogInfo( "FrameCheck: sequence is numbered from %d on disk, not the comp's %d - the Output Module has its own Starting #" % ( baseFrame, startFrame ) )

                self.LogInfo( "FrameCheck: verifying %d frames from %d of \"%s\"" % ( frameCount, baseFrame, outputFile ) )

                ( missing, bad, verified ) = self.ClassifyFrames( found, baseFrame, frameCount, thresholdInBytes, checkIntegrity, threadCount, outlierPercent )
                missingFrames.extend( missing )
                badPaths.extend( bad )
                verifiedCount += verified

            if unreadableCount > 0:
                self.LogWarning( "FrameCheck: %d output(s) could not be read, taking no action on this job" % unreadableCount )
                return

            if sequenceCount == 0:
                self.LogInfo( "FrameCheck: no image sequence outputs found, nothing to verify" )
                return

            checkSeconds = time.time() - checkStarted
            badFrameCount = len( missingFrames ) + len( badPaths )

            # ── Clean sequence - normal terminal state ───────────────────────
            if badFrameCount == 0:
                if checkIntegrity:
                    self.LogInfo( "FrameCheck: sequence complete, %d frames verified in %.1f seconds" % ( verifiedCount, checkSeconds ) )
                else:
                    self.LogWarning( "FrameCheck: sequence complete, %d frames present and large enough, but NOT checked for damage - Check File Integrity is turned off in Configure Events" % verifiedCount )
                return

            allBadFrames = list( missingFrames ) + [ frame for ( frame, path, reason ) in badPaths ]
            frameReport = self.FormatFrameList( allBadFrames )

            self.LogWarning( "FrameCheck: found %d bad frame(s) - %d missing, %d present but unusable" % (
                badFrameCount, len( missingFrames ), len( badPaths ) ) )
            for ( frame, framePath, reason ) in badPaths[:self.MAX_REPORTED_FRAMES]:
                self.LogWarning( "FrameCheck: frame %d %s" % ( frame, reason ) )
            self.LogWarning( "FrameCheck: bad frames: %s" % frameReport )

            # ── Cap reached - suspend with a report, stop looping ────────────
            if passes >= maxHealPasses:
                self.CapJob( job, passes, badFrameCount, frameReport )
                return

            # ── Heal: delete undersized claims so the next pass re-renders ───
            deletedCount = 0
            for ( frame, framePath, reason ) in badPaths:
                try:
                    os.remove( framePath )
                    deletedCount += 1
                    self.LogInfo( "FrameCheck: deleted frame %d - \"%s\"" % ( frame, os.path.basename( framePath ) ) )
                except:
                    self.LogWarning( "FrameCheck: failed to delete \"%s\" because %s" % ( framePath, traceback.format_exc() ) )

            passes += 1

            try:
                job.SetJobExtraInfoKeyValue( self.PASSES_KEY, str( passes ) )
                job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "Healing" )
                RepositoryUtils.SaveJob( job )
            except:
                self.LogWarning( "FrameCheck: failed to save heal counter, aborting requeue to avoid an unbounded loop:\n%s" % traceback.format_exc() )
                return

            RepositoryUtils.AddJobHistoryEntry( job.JobId,
                "FrameCheck pass %d of %d: deleted %d bad frame(s), requeuing. Frames: %s" % (
                    passes, maxHealPasses, deletedCount, frameReport ) )

            # Hold any dependents the pending job scan already released, before
            # requeuing, so nothing is encoding while the sequence is incomplete.
            heldCount = 0
            if self.GetBooleanConfigEntryWithDefault( "HoldDependentJobs", True ):
                heldCount = self.HoldDependents( job, "is being healed and needs frames re-rendered" )

            RepositoryUtils.RequeueJob( job )

            self.LogInfo( "FrameCheck: pass %d of %d - deleted %d frame(s), %d frame(s) still to render, %d dependent job(s) held, job requeued" % (
                passes, maxHealPasses, deletedCount, badFrameCount, heldCount ) )

        except:
            # Never let an event failure take a job down with it.
            self.LogWarning( "FrameCheck: unhandled error, job left untouched:\n%s" % traceback.format_exc() )

    ## Marks the job as capped and leaves it suspended for manual attention.
    # A Completed job has no incomplete tasks, so SuspendJob alone would be a
    # no-op - the job is requeued first so the suspend has something to hold.
    def CapJob( self, job, passes, badFrameCount, frameReport ):
        message = "FrameCheck stopped after %d pass(es): %d frame(s) still missing or undersized. Frames: %s" % (
            passes, badFrameCount, frameReport )

        self.LogWarning( "FrameCheck: %s" % message )

        try:
            # "Capping" while this method does its own requeue, so the requeue
            # hook does not read it as somebody retrying the job by hand.
            job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "Capping" )
            RepositoryUtils.SaveJob( job )
        except:
            self.LogWarning( "FrameCheck: failed to mark job as capped, leaving it Completed:\n%s" % traceback.format_exc() )
            return

        RepositoryUtils.AddJobHistoryEntry( job.JobId, message )

        # The sequence is still incomplete, so dependents must not run on it.
        # They stay pending until someone fixes the job and completes it.
        if self.GetBooleanConfigEntryWithDefault( "HoldDependentJobs", True ):
            self.HoldDependents( job, "has an incomplete sequence and needs manual attention" )

        try:
            RepositoryUtils.RequeueJob( job )
            RepositoryUtils.SuspendJob( job )
            self.LogWarning( "FrameCheck: job suspended for manual attention - resume or requeue it to have it checked again" )
        except:
            self.LogWarning( "FrameCheck: failed to suspend job:\n%s" % traceback.format_exc() )

        # Settle on the final state only once the requeue/suspend is done, so a
        # later requeue or resume can be recognised as a deliberate retry.
        try:
            job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "Capped" )
            RepositoryUtils.SaveJob( job )
        except:
            self.LogWarning( "FrameCheck: failed to settle capped state:\n%s" % traceback.format_exc() )
