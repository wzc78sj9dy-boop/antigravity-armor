Option Explicit
Dim shell, files, command, argument, runner
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
runner = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "background.ps1")
command = Chr(34) & shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe") & Chr(34)
command = command & " -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File " & Chr(34) & runner & Chr(34)
For Each argument In WScript.Arguments
    If InStr(argument, Chr(34)) > 0 Then WScript.Quit 87
    command = command & " " & Chr(34) & argument & Chr(34)
Next
WScript.Quit shell.Run(command, 0, True)
