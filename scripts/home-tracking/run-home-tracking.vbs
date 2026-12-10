' Hidden launcher for HorusHomeTracking scheduled task
Option Explicit
Dim fso, shell, dir, ps1, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\run-home-tracking.ps1"
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """"
' Run(cmd, 0=hidden window, True=wait for exit)
shell.Run cmd, 0, True
