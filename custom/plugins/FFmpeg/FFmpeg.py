#!/usr/bin/env python3
from __future__ import absolute_import
import re
from System import *
from System.Diagnostics import *
from System.IO import *

from Deadline.Plugins import DeadlinePlugin, PluginType
from Deadline.Scripting import *
from six.moves import range

def GetDeadlinePlugin():
    return FFmpegPlugin()

def CleanupDeadlinePlugin( deadlinePlugin ):
    deadlinePlugin.Cleanup()
    
class FFmpegPlugin(DeadlinePlugin):
    
    def __init__( self ):
        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderExecutableCallback += self.RenderExecutable
        self.RenderArgumentCallback += self.RenderArgument
        self.PreRenderTasksCallback += self.PreRenderTasks
        self.PostRenderTasksCallback += self.PostRenderTasks
    
    def Cleanup(self):
        for stdoutHandler in self.StdoutHandlers:
            del stdoutHandler.HandleCallback
        
        del self.InitializeProcessCallback
        del self.RenderExecutableCallback
        del self.RenderArgumentCallback
        del self.PreRenderTasksCallback
        del self.PostRenderTasksCallback
    
    def InitializeProcess(self):
        self.SingleFramesOnly=False
        self.StdoutHandling=True
        self.ProcessPriority = ProcessPriorityClass.RealTime

        
        self.AddStdoutHandlerCallback(".*Error.*").HandleCallback += self.HandleStdoutError

        # Frame-based progress: FFmpeg emits "frame=N" to stdout (zero-indexed from start of encode)
        self.AddStdoutHandlerCallback( r"\bframe=\s*(\d+)\b" ).HandleCallback += self.HandleStdoutProgress
    
    def RenderExecutable(self):
        FFmpegExeList = self.GetConfigEntry("FFmpeg_RenderExecutable")
        FFmpegExe = FileUtils.SearchFileList( FFmpegExeList )
        
        if( FFmpegExe == "" ):
            self.FailRender( "No file found in the semicolon separated list \"" + FFmpegExeList+ "\". The path to the render executable can be configured from the Plugin Configuration in the Deadline Monitor." )
        
        return FFmpegExe
        
    def RenderArgument(self):
        # ── Chunk mode ──────────────────────────────────────────────────
        # If the submitter wrote per-task chunk keys (ChunkStartFrame_N,
        # ChunkFrameCount_N, ChunkOutputFile_N), use them to override
        # the base InputArgs/OutputArgs/OutputFile for this task.
        taskId = str(self.GetCurrentTaskId())
        chunkStart  = self.GetPluginInfoEntryWithDefault("ChunkStartFrame_"  + taskId, "")
        chunkCount  = self.GetPluginInfoEntryWithDefault("ChunkFrameCount_"  + taskId, "")
        chunkOutput = self.GetPluginInfoEntryWithDefault("ChunkOutputFile_"  + taskId, "")
        isChunk = (chunkStart != "" and chunkCount != "" and chunkOutput != "")

        if isChunk:
            self.LogInfo("Chunk mode: task %s  startFrame=%s  frames=%s" % (taskId, chunkStart, chunkCount))
            self.LogInfo("Chunk output: %s" % chunkOutput)

        outputFile = self.GetPluginInfoEntryWithDefault( "OutputFile", "" )
        # Chunk override: redirect output to the per-task chunk file
        if isChunk:
            outputFile = chunkOutput
        outputFile = RepositoryUtils.CheckPathMapping( outputFile )
        outputFile = self.ProcessPath( outputFile )
        
        outputArgs = self.GetPluginInfoEntryWithDefault( "OutputArgs", "" )
        # Chunk override: inject -frames:v to limit encode length
        if isChunk:
            outputArgs = "-frames:v " + chunkCount + " " + outputArgs
        additionalArgs = self.GetPluginInfoEntryWithDefault( "AdditionalArgs", "" )
        useSameArgs = self.GetBooleanPluginInfoEntryWithDefault( "UseSameInputArgs", False )
        
        videoPreset = self.GetPluginInfoEntryWithDefault( "VideoPreset", "" )
        videoPreset = RepositoryUtils.CheckPathMapping( videoPreset )
        videoPreset = self.ProcessPath( videoPreset )
        
        audioPreset = self.GetPluginInfoEntryWithDefault( "AudioPreset", "" )
        audioPreset = RepositoryUtils.CheckPathMapping( audioPreset )
        audioPreset = self.ProcessPath( audioPreset )
        
        subtitlePreset = self.GetPluginInfoEntryWithDefault( "SubtitlePreset", "" )
        subtitlePreset = RepositoryUtils.CheckPathMapping( subtitlePreset )
        subtitlePreset = self.ProcessPath( subtitlePreset )
        
        if useSameArgs:
            inputArgs0 = self.GetPluginInfoEntryWithDefault( "InputArgs0", "" )
            
        if( outputFile == "" ):
            self.FailRender( "No output file was specified." )
        
        renderArgument = ""
        
        if useSameArgs:
            self.LogInfo( "UseSameInputArgs = True" )
        else:
            self.LogInfo( "UseSameInputArgs = False" )
        
        for i in range(0,9):
            inputFile = self.GetPluginInfoEntryWithDefault( "InputFile%d" % i, "" )
            inputArgs = self.GetPluginInfoEntryWithDefault( "InputArgs%d" % i, "" )
            replacePadding = self.GetBooleanPluginInfoEntryWithDefault( "ReplacePadding%d" % i, True )
            
            if inputFile != "":
                inputFile = RepositoryUtils.CheckPathMapping( inputFile )
                inputFile = self.ProcessPath( inputFile )
                
                # img-%03d
                if replacePadding:
                    currPadding = FrameUtils.GetFrameStringFromFilename( inputFile )
                    paddingSize = len( currPadding )
                    
                    if '-' in currPadding:
                        front = "-%"
                        paddingSize = paddingSize - 1
                    else:
                        front = "%"
                    
                    if paddingSize > 0:
                        padding = front + StringUtils.ToZeroPaddedString( paddingSize, 2, False ) + "d"
                        inputFile = FrameUtils.SubstituteFrameNumber( inputFile, padding )
                
                if (useSameArgs and inputArgs0 != ""):
                    args = inputArgs0
                    # Chunk override: replace -start_number with chunk's start frame
                    if isChunk and i == 0:
                        args = re.sub(r'-start_number\s+\d+', '-start_number ' + chunkStart, args)
                    renderArgument += "%s " % args
                elif (not useSameArgs and inputArgs != ""):
                    args = inputArgs
                    if isChunk and i == 0:
                        args = re.sub(r'-start_number\s+\d+', '-start_number ' + chunkStart, args)
                    renderArgument += "%s " % args
                
                renderArgument += "-i \"%s\" " % inputFile
        
        if outputArgs != "":
            renderArgument += "%s " % outputArgs
        
        renderArgument += "-y \"%s\"" % outputFile
        
        if additionalArgs != "":
            renderArgument += " %s" % additionalArgs
            
        if videoPreset != "":
            renderArgument += " -vpre \"%s\"" % videoPreset
        
        if audioPreset != "":
            renderArgument += " -apre \"%s\"" % audioPreset
        
        if subtitlePreset != "":
            renderArgument += " -spre \"%s\"" % subtitlePreset
                
        return renderArgument
        
    def ProcessPath( self, filepath ):
        if SystemUtils.IsRunningOnWindows():
            filepath = filepath.replace("/","\\")
            if filepath.startswith( "\\" ) and not filepath.startswith( "\\\\" ):
                filepath = "\\" + filepath
        else:
            filepath = filepath.replace("\\","/")
        return filepath
        
    def PreRenderTasks(self):
        self.LogInfo( "FFmpeg job starting..." ) 
        
    def PostRenderTasks(self):
        self.LogInfo( "FFmpeg job finished." )
        
    def HandleStdoutError(self):
        self.FailRender( self.GetRegexMatch(0) )

    def HandleStdoutProgress(self):
        # Chunk mode: use per-task frame count for progress calculation
        taskId = str(self.GetCurrentTaskId())
        chunkCount = self.GetPluginInfoEntryWithDefault("ChunkFrameCount_" + taskId, "")
        if chunkCount:
            try:
                frameCount = int(chunkCount)
                currFrame  = int(self.GetRegexMatch(1))
                self.SetProgress( min(100, 100 * currFrame // frameCount) )
            except (ValueError, IndexError):
                pass
            return

        # Non-chunk mode: ExtraInfo0 = "startFrame-endFrame"
        # FFmpeg's frame= counter is zero-indexed from start of encode, not source frame numbers.
        rangeStr = self.GetJob().JobExtraInfo0
        if not rangeStr or "-" not in rangeStr:
            return
        try:
            parts      = rangeStr.split("-")
            startFrame = int(parts[0])
            endFrame   = int(parts[1])
            frameCount = abs(endFrame - startFrame) + 1
            currFrame  = int(self.GetRegexMatch(1))
            self.SetProgress( min(100, 100 * currFrame // frameCount) )
        except (ValueError, IndexError):
            pass
