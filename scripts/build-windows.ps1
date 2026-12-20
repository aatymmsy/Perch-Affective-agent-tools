$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw 'Windows .NET Framework compiler not found' }
$version = (Get-Content -Raw -LiteralPath (Join-Path $projectRoot 'package.json') | ConvertFrom-Json).version
$destination = Join-Path $projectRoot 'dist\Perch'
# Only copy release files into a fresh directory. A previous extraction can contain user data.
if (Test-Path -LiteralPath $destination) {
  $destination = Join-Path $projectRoot ("dist\build-" + [guid]::NewGuid().ToString('N') + "\Perch")
}
New-Item -ItemType Directory -Force -Path $destination | Out-Null
foreach ($name in @('src','public','docs','scripts','tests','package.json','package-lock.json','playwright.config.mjs','README.md','README.en.md','LICENSE','CHANGELOG.md','SECURITY.md','CONTRIBUTING.md')) {
  Copy-Item -LiteralPath (Join-Path $projectRoot $name) -Destination $destination -Recurse -Force
}
Get-ChildItem -LiteralPath $projectRoot -Filter '*.cmd' | Copy-Item -Destination $destination -Force
$launcherName = ([string][char]0x6816) + '.exe'
& $compiler /nologo /codepage:65001 /target:winexe "/out:$destination\$launcherName" "/win32icon:$projectRoot\public\icon.ico" /reference:System.Windows.Forms.dll /reference:Microsoft.CSharp.dll "$projectRoot\src\windows\Launcher.cs"
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed' }
Compress-Archive -LiteralPath $destination -DestinationPath (Join-Path $projectRoot "dist\Perch-$version-windows.zip") -Force
Write-Output "Built dist/Perch-$version-windows.zip (requires Node.js 24+)"
