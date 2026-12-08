# Refresh the Node backend bundled inside desktop/resources/app.
#
# PowerShell twin of sync-app.sh: Windows ships no bash by default, and the
# desktop build is a Windows-first artifact.
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $PSScriptRoot "resources/app"

if (Test-Path $app) { Remove-Item -Recurse -Force $app }
New-Item -ItemType Directory -Path (Join-Path $app "node_modules") -Force | Out-Null

foreach ($file in @("package.json", "package-lock.json", "tsconfig.json")) {
  Copy-Item (Join-Path $root $file) (Join-Path $app $file)
}
foreach ($dir in @("src", "scripts", "web")) {
  Copy-Item (Join-Path $root $dir) (Join-Path $app $dir) -Recurse
}

$modules = @("@earendil-works", "tsx", "esbuild", "@esbuild")
foreach ($module in $modules) {
  $source = Join-Path $root "node_modules/$module"
  if (-not (Test-Path $source)) { throw "missing node_modules/$module; run npm install first" }
  Copy-Item $source (Join-Path $app "node_modules") -Recurse
}

Write-Host "refreshed $app"
Write-Host "now run: cd desktop; go tool mygo build"
