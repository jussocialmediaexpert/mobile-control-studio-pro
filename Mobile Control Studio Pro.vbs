Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = baseDir

' Start node server.js completely silently (no black console window)
shell.Run "cmd /c node server.js", 0, False

' Wait briefly for server boot, then open standalone app window
WScript.Sleep 1200
shell.Run "msedge --app=http://127.0.0.1:3847 --window-size=1180,740", 1, False
