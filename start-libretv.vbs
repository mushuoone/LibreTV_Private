' Launch LibreTV silently (no console window)
Set sh = CreateObject("WScript.Shell")
sh.Run """" & Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\")) & "start-libretv.bat" & """", 0, False