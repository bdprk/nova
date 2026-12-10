# Refresh the Node backend bundled inside desktop/resources/app.
#
# PowerShell twin of sync-app.sh: Windows ships no bash by default, and the
# desktop build is a Windows-first artifact.
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $PSScriptRoot "resources/app"

if (Test-Path $app) { Remove-Item -Recurse -Force $app }
New-Item -ItemType Directory -Path $app -Force | Out-Null

foreach ($file in @("package.json", "package-lock.json", "tsconfig.json")) {
  Copy-Item (Join-Path $root $file) (Join-Path $app $file)
}
foreach ($dir in @("src", "scripts", "web")) {
  Copy-Item (Join-Path $root $dir) (Join-Path $app $dir) -Recurse
}

# Copy the whole production dependency tree from the lockfile. A hand-picked
# list used to omit pi-ai's lazy provider modules and every channel SDK, so the
# packaged backend booted only while it could resolve them from the repo.
& node (Join-Path $PSScriptRoot "copy-prod-modules.mjs") $app
if ($LASTEXITCODE -ne 0) { throw "copy-prod-modules failed" }

Write-Host "refreshed $app"
Write-Host "now run: cd desktop; go tool mygo build"
