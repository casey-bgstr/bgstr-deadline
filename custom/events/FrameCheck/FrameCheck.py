###############################################################################
# MMRFrameCheck.py
#
# Deadline OnJobFinished event plugin.
#
# Verifies After Effects Multi-Machine Render (MMR) image sequence jobs after
# the whole job completes. Any expected frame that is missing or undersized
# (0kb / truncated) is deleted and the job is requeued, so the next MMR pass
# re-renders exactly those holes via AE's skip-existing-files mechanism.
#
# Necessary because the AfterEffects plugin skips all output validation in MMR
# mode, and because a requeue alone cannot heal a claimed-but-corrupt frame:
# skip-existing sees the orphaned 0kb file and skips it forever.
#
# Author:  BGSTR Pipeline
# Version: 1.0
###############################################################################
from __future__ import absolute_import

import os
import sys
import traceback

from Deadline.Events import DeadlineEventListener
from Deadline.Scripting import RepositoryUtils, FrameUtils, PathUtils


def GetDeadlineEventListener():
    return MMRFrameCheckListener()


def CleanupDeadlineEventListener( eventListener ):
    eventListener.Cleanup()


class MMRFrameCheckListener( DeadlineEventListener ):

    # ExtraInfo keys written onto the job to bound the heal loop.
    PASSES_KEY = "FrameCheckPasses"
    STATUS_KEY = "FrameCheckStatus"

    # Cap the number of frame numbers listed in a report, to keep it readable.
    MAX_REPORTED_FRAMES = 50

    def __init__( self ):
        if sys.version_info.major == 3:
            super().__init__()
        self.OnJobFinishedCallback += self.OnJobFinished
        self.OnJobSubmittedCallback += self.OnJobSubmitted
        self.OnJobRequeuedCallback += self.OnJobRequeued
        self.OnJobResumedCallback += self.OnJobResumed

    def Cleanup( self ):
        del self.OnJobFinishedCallback
        del self.OnJobSubmittedCallback
        del self.OnJobRequeuedCallback
        del self.OnJobResumedCallback

    ## ── State reset hooks ────────────────────────────────────────────────────
    # A capped job is skipped by OnJobFinished so the cap's own requeue cannot
    # re-enter this plugin. These hooks clear that mark whenever a person
    # deliberately gives the job another go, so it gets a fresh check.

    def ClearCheckState( self, job, reason ):
        try:
            job.SetJobExtraInfoKeyValue( self.PASSES_KEY, "0" )
            job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "" )
            RepositoryUtils.SaveJob( job )
            self.LogInfo( "MMR Frame Check: cleared previous check state on \"%s\" (%s) - it will be checked again when it finishes" % ( job.JobName, reason ) )
        except:
            self.LogWarning( "MMR Frame Check: failed to clear check state:\n%s" % traceback.format_exc() )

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
            self.LogWarning( "MMR Frame Check: error in OnJobSubmitted:\n%s" % traceback.format_exc() )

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
            self.LogWarning( "MMR Frame Check: error resetting check state:\n%s" % traceback.format_exc() )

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
                    self.LogWarning( "MMR Frame Check: skipping output %d, no directory to resolve \"%s\"" % ( i, outputFile ) )
                    continue

            outputFile = RepositoryUtils.CheckPathMapping( outputFile )
            outputFile = PathUtils.ToPlatformIndependentPath( outputFile )
            outputPaths.append( outputFile )

        return outputPaths

    ## Scans the output folder once and returns { frameNumber: fullPath } for
    # every file matching the padded filename pattern. One directory read is
    # cheaper than a stat per expected frame, and it lets the real on-disk
    # numbering be discovered rather than assumed.
    def ScanExistingFrames( self, outputFile ):
        outputDir = os.path.dirname( outputFile )
        fileName = os.path.basename( outputFile )

        padStart = fileName.find( "#" )
        padEnd = fileName.rfind( "#" ) + 1
        prefix = fileName[:padStart]
        suffix = fileName[padEnd:]

        found = {}

        for entry in os.listdir( outputDir ):
            if not entry.startswith( prefix ) or not entry.endswith( suffix ):
                continue

            digits = entry[ len( prefix ) : len( entry ) - len( suffix ) ] if suffix else entry[ len( prefix ): ]
            if not digits or not digits.isdigit():
                continue

            found[ int( digits ) ] = os.path.join( outputDir, entry )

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

    ## Returns ( missingFrames, undersizedPaths, verifiedCount ) for one output.
    def ClassifyFrames( self, found, baseFrame, frameCount, thresholdInBytes ):
        missingFrames = []
        undersizedPaths = []
        verifiedCount = 0

        for offset in range( frameCount ):
            frame = baseFrame + offset

            if frame not in found:
                missingFrames.append( frame )
                continue

            framePath = found[ frame ]

            try:
                fileSize = os.path.getsize( framePath )
            except:
                missingFrames.append( frame )
                continue

            if fileSize < thresholdInBytes:
                undersizedPaths.append( ( frame, framePath ) )
            else:
                verifiedCount += 1

        return ( missingFrames, undersizedPaths, verifiedCount )

    ## Finds every job that lists the given job as a dependency and has already
    # been released by the pending job scan. Jobs still in the Pending state are
    # ignored - they are already waiting and will re-evaluate on their own.
    def GetReleasedDependents( self, jobId ):
        dependents = []

        try:
            jobs = RepositoryUtils.GetJobsInState( ( "Active", "Completed", "Failed", "Suspended" ) )
        except:
            self.LogWarning( "MMR Frame Check: GetJobsInState failed, falling back to a full job scan" )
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
            self.LogWarning( "MMR Frame Check: failed to look up dependent jobs:\n%s" % traceback.format_exc() )
            return 0

        for dependent in dependents:
            try:
                RepositoryUtils.RequeueJob( dependent )
                RepositoryUtils.PendJob( dependent )
                RepositoryUtils.AddJobHistoryEntry( dependent.JobId,
                    "Requeued and pended by MMR Frame Check: dependency \"%s\" %s" % ( job.JobName, reason ) )
                heldCount += 1
                self.LogInfo( "MMR Frame Check: held dependent job \"%s\" (%s)" % ( dependent.JobName, dependent.JobId ) )
            except:
                self.LogWarning( "MMR Frame Check: failed to hold dependent job \"%s\":\n%s" % ( dependent.JobId, traceback.format_exc() ) )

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

            self.LogInfo( "MMR Frame Check: checking job \"%s\" (%s)" % ( job.JobName, job.JobId ) )

            # ── Frame range ──────────────────────────────────────────────────
            # The task list is Frames=1-taskCount (dummy tasks) and is useless
            # for validation. The MMR keys hold the real display frame numbers.
            try:
                startFrame = int( self.GetPluginInfoValue( job, "MultiMachineStartFrame" ) )
                endFrame = int( self.GetPluginInfoValue( job, "MultiMachineEndFrame" ) )
            except:
                self.LogWarning( "MMR Frame Check: MultiMachineStartFrame/EndFrame missing or invalid, skipping job" )
                return

            if startFrame < 0 or endFrame < 0 or endFrame < startFrame:
                self.LogWarning( "MMR Frame Check: frame range %d-%d is not valid, skipping job" % ( startFrame, endFrame ) )
                return

            # ── Config ───────────────────────────────────────────────────────
            sizeThresholdKB = self.GetIntegerConfigEntryWithDefault( "SizeThresholdKB", 1 )
            maxHealPasses = self.GetIntegerConfigEntryWithDefault( "MaxHealPasses", 3 )
            thresholdInBytes = sizeThresholdKB * 1024

            # ── Loop guard (read) ────────────────────────────────────────────
            try:
                passes = int( self.GetExtraInfoValue( job, self.PASSES_KEY ) )
            except:
                passes = 0

            healStatus = self.GetExtraInfoValue( job, self.STATUS_KEY )

            # Already capped and reported - never touch the job again, or the
            # requeue/suspend below could re-enter this event indefinitely.
            if healStatus == "Capped":
                self.LogInfo( "MMR Frame Check: job already capped at %d passes, taking no action" % passes )
                return

            # ── Validate every output module ─────────────────────────────────
            missingFrames = []
            undersizedPaths = []
            verifiedCount = 0
            sequenceCount = 0
            unreadableCount = 0

            for outputFile in self.BuildOutputPaths( job ):
                if "#" not in outputFile:
                    self.LogInfo( "MMR Frame Check: skipping non-sequence output \"%s\"" % outputFile )
                    continue

                # If the output folder itself cannot be read, this is a path
                # mapping or drive access problem on the event host, not a bad
                # render. Acting on it would condemn a perfectly good sequence.
                outputDir = os.path.dirname( outputFile )
                if not os.path.isdir( outputDir ):
                    self.LogWarning( "MMR Frame Check: cannot read output directory \"%s\" - check Repository Options > Mapped Paths, and that this machine has the drive mapped for the account the service runs as" % outputDir )
                    unreadableCount += 1
                    continue

                sequenceCount += 1
                frameCount = endFrame - startFrame + 1

                found = self.ScanExistingFrames( outputFile )
                baseFrame = self.DetectBaseFrame( found, startFrame, frameCount )

                if baseFrame is None:
                    self.LogWarning( "MMR Frame Check: no frames at all match \"%s\" - refusing to act, this is a path or naming problem rather than a bad render" % os.path.basename( outputFile ) )
                    unreadableCount += 1
                    sequenceCount -= 1
                    continue

                if baseFrame != startFrame:
                    self.LogInfo( "MMR Frame Check: sequence is numbered from %d on disk, not the comp's %d - the Output Module has its own Starting #" % ( baseFrame, startFrame ) )

                self.LogInfo( "MMR Frame Check: verifying %d frames from %d of \"%s\"" % ( frameCount, baseFrame, outputFile ) )

                ( missing, undersized, verified ) = self.ClassifyFrames( found, baseFrame, frameCount, thresholdInBytes )
                missingFrames.extend( missing )
                undersizedPaths.extend( undersized )
                verifiedCount += verified

            if unreadableCount > 0:
                self.LogWarning( "MMR Frame Check: %d output(s) could not be read, taking no action on this job" % unreadableCount )
                return

            if sequenceCount == 0:
                self.LogInfo( "MMR Frame Check: no image sequence outputs found, nothing to verify" )
                return

            badFrameCount = len( missingFrames ) + len( undersizedPaths )

            # ── Clean sequence - normal terminal state ───────────────────────
            if badFrameCount == 0:
                self.LogInfo( "MMR Frame Check: sequence complete, %d frames verified" % verifiedCount )
                return

            allBadFrames = list( missingFrames ) + [ frame for ( frame, path ) in undersizedPaths ]
            frameReport = self.FormatFrameList( allBadFrames )

            self.LogWarning( "MMR Frame Check: found %d bad frame(s) - %d missing, %d under %d KB" % (
                badFrameCount, len( missingFrames ), len( undersizedPaths ), sizeThresholdKB ) )
            self.LogWarning( "MMR Frame Check: bad frames: %s" % frameReport )

            # ── Cap reached - suspend with a report, stop looping ────────────
            if passes >= maxHealPasses:
                self.CapJob( job, passes, badFrameCount, frameReport )
                return

            # ── Heal: delete undersized claims so the next pass re-renders ───
            deletedCount = 0
            for ( frame, framePath ) in undersizedPaths:
                try:
                    os.remove( framePath )
                    deletedCount += 1
                    self.LogInfo( "MMR Frame Check: deleted frame %d - \"%s\"" % ( frame, os.path.basename( framePath ) ) )
                except:
                    self.LogWarning( "MMR Frame Check: failed to delete \"%s\" because %s" % ( framePath, traceback.format_exc() ) )

            passes += 1

            try:
                job.SetJobExtraInfoKeyValue( self.PASSES_KEY, str( passes ) )
                job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "Healing" )
                RepositoryUtils.SaveJob( job )
            except:
                self.LogWarning( "MMR Frame Check: failed to save heal counter, aborting requeue to avoid an unbounded loop:\n%s" % traceback.format_exc() )
                return

            RepositoryUtils.AddJobHistoryEntry( job.JobId,
                "MMR Frame Check pass %d of %d: deleted %d bad frame(s), requeuing. Frames: %s" % (
                    passes, maxHealPasses, deletedCount, frameReport ) )

            # Hold any dependents the pending job scan already released, before
            # requeuing, so nothing is encoding while the sequence is incomplete.
            heldCount = 0
            if self.GetBooleanConfigEntryWithDefault( "HoldDependentJobs", True ):
                heldCount = self.HoldDependents( job, "is being healed and needs frames re-rendered" )

            RepositoryUtils.RequeueJob( job )

            self.LogInfo( "MMR Frame Check: pass %d of %d - deleted %d frame(s), %d frame(s) still to render, %d dependent job(s) held, job requeued" % (
                passes, maxHealPasses, deletedCount, badFrameCount, heldCount ) )

        except:
            # Never let an event failure take a job down with it.
            self.LogWarning( "MMR Frame Check: unhandled error, job left untouched:\n%s" % traceback.format_exc() )

    ## Marks the job as capped and leaves it suspended for manual attention.
    # A Completed job has no incomplete tasks, so SuspendJob alone would be a
    # no-op - the job is requeued first so the suspend has something to hold.
    def CapJob( self, job, passes, badFrameCount, frameReport ):
        message = "MMR Frame Check stopped after %d pass(es): %d frame(s) still missing or undersized. Frames: %s" % (
            passes, badFrameCount, frameReport )

        self.LogWarning( "MMR Frame Check: %s" % message )

        try:
            # "Capping" while this method does its own requeue, so the requeue
            # hook does not read it as somebody retrying the job by hand.
            job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "Capping" )
            RepositoryUtils.SaveJob( job )
        except:
            self.LogWarning( "MMR Frame Check: failed to mark job as capped, leaving it Completed:\n%s" % traceback.format_exc() )
            return

        RepositoryUtils.AddJobHistoryEntry( job.JobId, message )

        # The sequence is still incomplete, so dependents must not run on it.
        # They stay pending until someone fixes the job and completes it.
        if self.GetBooleanConfigEntryWithDefault( "HoldDependentJobs", True ):
            self.HoldDependents( job, "has an incomplete sequence and needs manual attention" )

        try:
            RepositoryUtils.RequeueJob( job )
            RepositoryUtils.SuspendJob( job )
            self.LogWarning( "MMR Frame Check: job suspended for manual attention - resume or requeue it to have it checked again" )
        except:
            self.LogWarning( "MMR Frame Check: failed to suspend job:\n%s" % traceback.format_exc() )

        # Settle on the final state only once the requeue/suspend is done, so a
        # later requeue or resume can be recognised as a deliberate retry.
        try:
            job.SetJobExtraInfoKeyValue( self.STATUS_KEY, "Capped" )
            RepositoryUtils.SaveJob( job )
        except:
            self.LogWarning( "MMR Frame Check: failed to settle capped state:\n%s" % traceback.format_exc() )
