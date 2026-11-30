param(
  [string]$Output = (Join-Path $PSScriptRoot 'NOVAGENDA.exe')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw 'No se encontró csc.exe de .NET Framework.' }
$pkg = Join-Path $env:TEMP 'Microsoft.Web.WebView2.nupkg'
$wv = Join-Path $env:TEMP 'novagenda-webview2'
if (-not (Test-Path (Join-Path $wv 'lib\net462\Microsoft.Web.WebView2.Core.dll'))) {
  Invoke-WebRequest 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2' -OutFile $pkg
  Remove-Item $wv -Recurse -Force -ErrorAction SilentlyContinue
  Expand-Archive -Path $pkg -DestinationPath $wv -Force
}
$refs = @(
  "/r:$(Join-Path $wv 'lib\net462\Microsoft.Web.WebView2.Core.dll')",
  "/r:$(Join-Path $wv 'lib\net462\Microsoft.Web.WebView2.WinForms.dll')",
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.dll',
  '/r:System.Core.dll', '/r:System.Net.dll'
)
& $csc /nologo /target:winexe /platform:x64 /optimize+ "/out:$Output" "/win32icon:$(Join-Path $root 'public\assets\novagenda.ico')" @refs (Join-Path $PSScriptRoot 'NOVAGENDA.cs')
if ($LASTEXITCODE -ne 0) { throw "Compilación fallida ($LASTEXITCODE)" }
Copy-Item (Join-Path $wv 'lib\net462\Microsoft.Web.WebView2.Core.dll') $PSScriptRoot -Force
Copy-Item (Join-Path $wv 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') $PSScriptRoot -Force
$loader = Get-ChildItem (Join-Path $wv 'runtimes\win-x64\native') -Filter 'WebView2Loader.dll' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($loader) { Copy-Item $loader.FullName $PSScriptRoot -Force }
Write-Host "Compilado: $Output"
