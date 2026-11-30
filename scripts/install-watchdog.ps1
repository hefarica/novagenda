# Mantiene NOVAGENDA disponible al iniciar sesión.
# Intenta una tarea programada y, si el equipo no permite crearla sin elevación,
# usa la carpeta Inicio del usuario (sin privilegios de administrador).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe -ErrorAction Stop).Source
$watchdog = Join-Path $root 'scripts\watchdog.mjs'
$taskName = 'NOVAGENDA-Watchdog'

if (-not (Test-Path $watchdog)) { throw "No existe $watchdog" }

$registered = $false
try {
  $action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $watchdog + '"') -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
    -Description 'NOVAGENDA: mantiene la app local disponible y la reinicia si cae.' -Force | Out-Null
  Start-ScheduledTask -TaskName $taskName
  $registered = $true
  Write-Host "Tarea '$taskName' registrada e iniciada."
} catch {
  Write-Warning "No se pudo crear la tarea programada: $($_.Exception.Message)"
}

$startup = [Environment]::GetFolderPath('Startup')
$launcher = Join-Path $startup 'NOVAGENDA-Watchdog.vbs'
$escapedRoot = $root.Replace('"', '""')
$escapedNode = $node.Replace('"', '""')
$escapedWatchdog = $watchdog.Replace('"', '""')
$vbs = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$escapedRoot"
sh.Run """$escapedNode"" ""$escapedWatchdog""", 0, False
"@
Set-Content -Path $launcher -Value $vbs -Encoding ASCII
Write-Host "Inicio automático de usuario: $launcher"
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $launcher + '"') -WindowStyle Hidden
Write-Host "Watchdog iniciado."
