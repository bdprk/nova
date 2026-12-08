#!/usr/bin/env pwsh
# Deploy this checkout to a box from Windows, where bash may be unavailable
# (WSL can fail to start) . Packaging uses the Windows tar.exe and the copy
# goes over scp; the remote side still runs deploy/install-instabox.sh.
#
#   pwsh scripts/deploy-instabox.ps1
#
[CmdletBinding()]
param(
  [string]$SshAlias = "instabox-xray-node",
  [string]$SshConfig = "",
  [string]$AppDir = "nova",
  [int]$Port = 4317
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$archive = Join-Path ([System.IO.Path]::GetTempPath()) ("nova-deploy-{0}.tar.gz" -f ([guid]::NewGuid().ToString("n").Substring(0, 8)))

$sshArgs = @("-o", "BatchMode=yes", "-o", "ConnectTimeout=20")
if ($SshConfig) { $sshArgs += @("-F", $SshConfig) }

$exclude = @(
  "./node_modules", "./data", "./.git", "./.env", "./nova.config.json",
  "./agent-failure-log", "./desktop/build", "./desktop/resources", "./docs/screenshots"
)
$tarArgs = @("-czf", $archive, "-C", $root)
foreach ($pattern in $exclude) { $tarArgs += @("--exclude", $pattern) }
$tarArgs += "."

Write-Host "==> packaging $root"
try {
  & tar.exe @tarArgs
  if ($LASTEXITCODE -ne 0) { throw "tar exited with $LASTEXITCODE" }

  $size = "{0:N1} MB" -f ((Get-Item $archive).Length / 1MB)
  Write-Host "==> uploading $size"
  & ssh.exe @sshArgs $SshAlias "rm -rf `$HOME/$AppDir; mkdir -p `$HOME/$AppDir"
  if ($LASTEXITCODE -ne 0) { throw "remote cleanup exited with $LASTEXITCODE" }
  & scp.exe @sshArgs $archive "${SshAlias}:/tmp/nova-deploy.tar.gz"
  if ($LASTEXITCODE -ne 0) { throw "scp exited with $LASTEXITCODE" }

  Write-Host "==> installing on $SshAlias"
  & ssh.exe @sshArgs $SshAlias "set -e; tar xzf /tmp/nova-deploy.tar.gz -C `$HOME/$AppDir; rm -f /tmp/nova-deploy.tar.gz; APP_DIR=`$HOME/$AppDir NOVA_PORT=$Port bash `$HOME/$AppDir/deploy/install-instabox.sh"
  if ($LASTEXITCODE -ne 0) { throw "installer exited with $LASTEXITCODE" }
}
finally {
  Remove-Item -LiteralPath $archive -ErrorAction SilentlyContinue
}
