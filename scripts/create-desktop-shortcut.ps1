# Crea el acceso directo NOVAGENDA en el Escritorio.
# Usa la app nativa si está compilada; si no, el lanzador de ventana de Chrome.
# Uso: powershell -ExecutionPolicy Bypass -File scripts\create-desktop-shortcut.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'NOVAGENDA.lnk'
$native = Join-Path $root 'desktop\NOVAGENDA.exe'
$vbs = Join-Path $root 'NOVAGENDA-Desktop.vbs'
$icon = Join-Path $root 'public\assets\novagenda.ico'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($lnk)
if (Test-Path $native) {
  $shortcut.TargetPath = $native
  $shortcut.Arguments = ''
  $shortcut.IconLocation = $icon + ',0'
} else {
  $shortcut.TargetPath = 'wscript.exe'
  $shortcut.Arguments = '"' + $vbs + '"'
  $shortcut.IconLocation = $icon + ',0'
}
$shortcut.WorkingDirectory = $root
$shortcut.Description = 'NOVAGENDA — tu nueva forma de organizarte'
$shortcut.Save()
Write-Host "Creado: $lnk"
