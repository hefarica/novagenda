' NOVAGENDA — lanzador de escritorio.
' Abre la app en modo ventana, sin barra de direcciones.
' Si existe novagenda.url, usa esa URL (por ejemplo, el VPS); si no, arranca
' el servidor local oculto y abre http://127.0.0.1:3000.
Option Explicit
Dim fso, sh, root, target, remoteFile, chrome, edge, health, tries
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = root
target = "http://127.0.0.1:3000"

remoteFile = fso.BuildPath(root, "novagenda.url")
If fso.FileExists(remoteFile) Then
  Dim f, line
  Set f = fso.OpenTextFile(remoteFile, 1)
  Do While Not f.AtEndOfStream
    line = Trim(f.ReadLine)
    If Len(line) > 0 And Left(line, 1) <> "#" Then target = line
  Loop
  f.Close
End If

If InStr(target, "127.0.0.1") > 0 Or InStr(target, "localhost") > 0 Then
  ' Comprueba si el servidor local ya responde.
  health = False
  On Error Resume Next
  Dim req
  Set req = CreateObject("MSXML2.XMLHTTP")
  req.Open "GET", "http://127.0.0.1:3000/api/health", False
  req.Send
  health = (req.Status = 200)
  On Error GoTo 0
  If Not health Then
    ' Arranca el servidor local sin ventana. El watchdog lo mantiene vivo.
    sh.Run "node start.mjs --no-open", 0, False
    tries = 0
    Do While tries < 20
      WScript.Sleep 500
      On Error Resume Next
      Set req = CreateObject("MSXML2.XMLHTTP")
      req.Open "GET", "http://127.0.0.1:3000/api/health", False
      req.Send
      health = (req.Status = 200)
      On Error GoTo 0
      If health Then Exit Do
      tries = tries + 1
    Loop
  End If
End If

chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
If fso.FileExists(chrome) Then
  sh.Run """" & chrome & """ --app=""" & target & """ --new-window", 1, False
ElseIf fso.FileExists(edge) Then
  sh.Run """" & edge & """ --app=""" & target & """ --new-window", 1, False
Else
  sh.Run target, 1, False
End If
