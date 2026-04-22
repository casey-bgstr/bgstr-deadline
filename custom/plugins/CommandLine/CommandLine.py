#!/usr/bin/env python3

from __future__ import absolute_import
import os
import re

from System.IO import Path
from System.Diagnostics import ProcessPriorityClass
from System.Text.RegularExpressions import Regex

from Deadline.Scripting import RepositoryUtils, StringUtils, FileUtils
from Deadline.Plugins import DeadlinePlugin, PluginType

from FranticX.Processes import ManagedProcess

######################################################################
## This is the function that Deadline calls to get an instance of the
## main DeadlinePlugin class.
######################################################################
def GetDeadlinePlugin():
    return CommandLinePlugin()

def CleanupDeadlinePlugin( deadlinePlugin ):
    deadlinePlugin.Cleanup()

######################################################################
## This is the main DeadlinePlugin class for the CommandLine plugin.
######################################################################
class CommandLinePlugin( DeadlinePlugin ):
    def __init__( self ):
        # type: () -> None
        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderTasksCallback += self.RenderTasks
        self.ShProcess = None
    
    def Cleanup( self ):
        # type: () -> None
        for stdoutHandler in self.StdoutHandlers:
            del stdoutHandler.HandleCallback

        del self.InitializeProcessCallback
        del self.RenderTasksCallback

        if self.ShProcess:
            self.ShProcess.Cleanup()
            del self.ShProcess
    
    def InitializeProcess( self ):
        # type: () -> None
        self.SingleFramesOnly = self.GetBooleanPluginInfoEntryWithDefault( "SingleFramesOnly", False )
        self.LogInfo( "Single Frames Only: %s" % self.SingleFramesOnly )

        self.PluginType = PluginType.Advanced
        self.StdoutHandling = True
        self.ProcessPriority = ProcessPriorityClass.High

        self.AddStdoutHandlerCallback( ".*Progress: (\d+)%.*" ).HandleCallback += self.HandleProgress

        # NotchLCProcessor emits "Reading frame N" per frame; compute % from ExtraInfo0 range
        self.AddStdoutHandlerCallback( r".*Reading frame (\d+).*" ).HandleCallback += self.HandleNotchProgress

    def RenderTasks( self ):
        # type: () -> None
        executable = self.GetRenderExecutable()
        arguments = self.GetRenderArguments()
        startupDir = self.GetStartupDirectory()

        shellExecute = self.GetBooleanPluginInfoEntryWithDefault( "ShellExecute", False )
        self.LogInfo( "Execute in Shell: %s" % shellExecute )

        if not shellExecute:
            self.LogInfo( "Invoking: Managed Direct Process" )
            self.ShProcess = DirectManagedProcess( self, executable, arguments, startupDir ) # type: ignore
            self.RunManagedProcess( self.ShProcess )
            exitCode = self.ShProcess.ExitCode # type: ignore
        else:
            self.LogInfo( "Invoking: Managed Shell Process" )
            self.ShProcess = ShellManagedProcess( self, arguments, startupDir ) # type: ignore
            self.RunManagedProcess( self.ShProcess )
            exitCode = self.ShProcess.ExitCode # type: ignore

        self.LogInfo( "Process returned: %s" % exitCode )

        if exitCode != 0:
            self.FailRender( "Process returned non-zero exit code '{}'".format( exitCode ) )

    def GetRenderExecutable( self ):
        # type: () -> str
        executable = RepositoryUtils.CheckPathMapping( self.GetPluginInfoEntryWithDefault( "Executable", "" ).strip() )
        if executable != "":
            self.LogInfo( "Executable: %s" % executable )
        return executable
    
    def GetRenderArguments( self ):
        # type: () -> str
        arguments = RepositoryUtils.CheckPathMapping( self.GetPluginInfoEntryWithDefault( "Arguments", "" ).strip() )

        arguments = re.sub( r"<(?i)STARTFRAME>", str( self.GetStartFrame() ), arguments )
        arguments = re.sub( r"<(?i)ENDFRAME>", str( self.GetEndFrame() ), arguments )
        arguments = re.sub( r"<(?i)QUOTE>", "\"", arguments)

        arguments = self.ReplacePaddedFrame( arguments, "<(?i)STARTFRAME%([0-9]+)>", self.GetStartFrame() )
        arguments = self.ReplacePaddedFrame( arguments, "<(?i)ENDFRAME%([0-9]+)>", self.GetEndFrame() )

        count = 0
        for filename in self.GetAuxiliaryFilenames():
            localAuxFile = Path.Combine( self.GetJobsDataDirectory(), filename )
            arguments = re.sub( r"<(?i)AUXFILE" + str( count ) + r">", localAuxFile.replace( "\\", "/" ), arguments )
            count += 1

        arguments = arguments.replace(u'\u201c', '"').replace(u'\u201d', '"')

        if arguments != "":
            self.LogInfo( "Arguments: %s" % arguments )
        
        return arguments

    def GetStartupDirectory( self ):
        # type: () -> str
        startupDir = self.GetPluginInfoEntryWithDefault( "StartupDirectory", "" ).strip()
        if startupDir != "":
            self.LogInfo( "Startup Directory: %s" % startupDir )
        return startupDir
    
    def ReplacePaddedFrame( self, arguments, pattern, frame ):
        # type: (str, str, int) -> str
        frameRegex = Regex( pattern )
        while True:
            frameMatch = frameRegex.Match( arguments )
            if frameMatch.Success:
                paddingSize = int( frameMatch.Groups[ 1 ].Value )
                if paddingSize > 0:
                    padding = StringUtils.ToZeroPaddedString( frame, paddingSize, False )
                else:
                    padding = str(frame)
                arguments = arguments.replace( frameMatch.Groups[ 0 ].Value, padding )
            else:
                break
        
        return arguments

    def HandleProgress( self ):
        # type: () -> None
        progress = float( self.GetRegexMatch(1) )
        self.SetProgress( progress )

    def HandleNotchProgress( self ):
        # type: () -> None
        # ExtraInfo0 = "startFrame-endFrame" (written by AE Deadline Submitter for NotchLC jobs)
        rangeStr = self.GetJob().JobExtraInfo0
        if not rangeStr or "-" not in rangeStr:
            return
        try:
            parts      = rangeStr.split( "-" )
            startFrame = int( parts[0] )
            endFrame   = int( parts[1] )
            frameCount = abs( endFrame - startFrame ) + 1
            currFrame  = int( self.GetRegexMatch(1) )
            self.SetProgress( 100 * ( currFrame - startFrame ) // frameCount )
        except ( ValueError, IndexError ):
            pass

#################################################################################
## This is the shell managed process for running SHELL commands.
#################################################################################
class ShellManagedProcess( ManagedProcess ):
    '''
    This class provides a Deadline Managed Process using a pre-selected shell executable and provided command/arguments
    '''
    
    def __init__( self, deadlinePlugin, argument, directory ):
        # type: (CommandLinePlugin, str, str) -> None
        self.deadlinePlugin = deadlinePlugin
        self.Argument = argument
        self.Directory = directory
        self.ExitCode = -1
        
        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderExecutableCallback += self.RenderExecutable
        self.RenderArgumentCallback += self.RenderArgument
        self.StartupDirectoryCallback += self.StartupDirectory
        self.CheckExitCodeCallback += self.CheckExitCode

    def Cleanup( self ):
        # type: () -> None
        for stdoutHandler in self.StdoutHandlers:
            del stdoutHandler.HandleCallback

        del self.InitializeProcessCallback
        del self.RenderExecutableCallback
        del self.RenderArgumentCallback
        del self.StartupDirectoryCallback
        del self.CheckExitCodeCallback
    
    def InitializeProcess( self ):
        # type: () -> None
        self.PopupHandling = True
        self.StdoutHandling = True
        self.HideDosWindow = True
        # Ensure child processes are killed and the parent process is terminated on exit
        self.UseProcessTree = True
        self.TerminateOnExit = True
        self.ProcessPriority = ProcessPriorityClass.High

        self.ShellString = self.deadlinePlugin.GetPluginInfoEntryWithDefault( "Shell", "default" )
        self.AddStdoutHandlerCallback( ".*Progress: (\d+)%.*" ).HandleCallback += self.HandleProgress
    
    def RenderExecutable( self ):
        # type: () -> str
        shellExecutable = ""
        if self.ShellString == "default":
            # Grab the default shell executable from the User's environment.
            shellExecutable = os.environ.get( "SHELL", "/bin/sh" )
        else:
            # Search the list of potential paths for the shell executable.
            shellExeList = self.deadlinePlugin.GetConfigEntry( "ShellExecutable_" + self.ShellString )
            shellExecutable = FileUtils.SearchFileList( shellExeList )
        
        if( shellExecutable == "" ):
            self.deadlinePlugin.FailRender( self.ShellString + " shell executable was not found in the semicolon separated list \"" + shellExeList + "\". The path to the shell executable can be configured from the Plugin Configuration in the Deadline Monitor." )
        
        return shellExecutable

    def RenderArgument( self ):
        # type: () -> str
        if self.ShellString == "cmd":
            return '/c "{}"'.format( self.Argument )
        else:
            # Since we're surrounding the command in double quotes, we need to escape the ones already there.
            # Literal quotes need special treatment; we'll deal with these later.
            escapedQuotes = self.Argument.replace(r'\"','<QUOTE>') 
            # The most universal way to escape nested quotes in a shell command is to first end
            # the 'current' quote block, escape the quote character, and re-start another block
            escapedQuotes = escapedQuotes.replace(r'"', r'"\""')
            # Doing the above on a \" string would result in \"\""; 
            # this mucks with any shells that *do* support escaping a " within a block using \" (e.g., bash),
            # so we move the backslash out of the block and escape it as well.
            escapedQuotes = escapedQuotes.replace('<QUOTE>', r'"\\\""')
            return '-c "{}"'.format( escapedQuotes )

    def StartupDirectory( self ):
        # type: () -> str
        return self.Directory

    def CheckExitCode( self, exitCode ):
        # type: (int) -> None
        self.ExitCode = exitCode

    def HandleProgress(self):
        # type: () -> None
        progress = float( self.GetRegexMatch(1) )
        self.deadlinePlugin.SetProgress( progress )

#################################################################################
## Managed process that runs an executable directly (no shell wrapper).
## Enables stdout capture for progress reporting on non-shell CommandLine jobs.
#################################################################################
class DirectManagedProcess( ManagedProcess ):

    def __init__( self, deadlinePlugin, executable, argument, directory ):
        # type: (CommandLinePlugin, str, str, str) -> None
        self.deadlinePlugin = deadlinePlugin
        self.Executable = executable
        self.Argument = argument
        self.Directory = directory
        self.ExitCode = -1

        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderExecutableCallback += self.RenderExecutable
        self.RenderArgumentCallback += self.RenderArgument
        self.StartupDirectoryCallback += self.StartupDirectory
        self.CheckExitCodeCallback += self.CheckExitCode

    def Cleanup( self ):
        # type: () -> None
        for stdoutHandler in self.StdoutHandlers:
            del stdoutHandler.HandleCallback

        del self.InitializeProcessCallback
        del self.RenderExecutableCallback
        del self.RenderArgumentCallback
        del self.StartupDirectoryCallback
        del self.CheckExitCodeCallback

    def InitializeProcess( self ):
        # type: () -> None
        self.PopupHandling = True
        self.StdoutHandling = True
        self.HideDosWindow = True
        self.UseProcessTree = True
        self.TerminateOnExit = True
        self.ProcessPriority = ProcessPriorityClass.High

        # Generic percentage handler
        self.AddStdoutHandlerCallback( ".*Progress: (\d+)%.*" ).HandleCallback += self.HandleProgress
        # NotchLCProcessor: "Reading frame N" — compute % from ExtraInfo0 range
        self.AddStdoutHandlerCallback( r".*Reading frame (\d+).*" ).HandleCallback += self.HandleNotchProgress

    def RenderExecutable( self ):
        # type: () -> str
        return self.Executable

    def RenderArgument( self ):
        # type: () -> str
        return self.Argument

    def StartupDirectory( self ):
        # type: () -> str
        return self.Directory

    def CheckExitCode( self, exitCode ):
        # type: (int) -> None
        self.ExitCode = exitCode

    def HandleProgress( self ):
        # type: () -> None
        progress = float( self.GetRegexMatch(1) )
        self.deadlinePlugin.SetProgress( progress )

    def HandleNotchProgress( self ):
        # type: () -> None
        rangeStr = self.deadlinePlugin.GetJob().JobExtraInfo0
        if not rangeStr or "-" not in rangeStr:
            return
        try:
            parts      = rangeStr.split( "-" )
            startFrame = int( parts[0] )
            endFrame   = int( parts[1] )
            frameCount = abs( endFrame - startFrame ) + 1
            currFrame  = int( self.GetRegexMatch(1) )
            self.deadlinePlugin.SetProgress( 100 * ( currFrame - startFrame ) // frameCount )
        except ( ValueError, IndexError ):
            pass
