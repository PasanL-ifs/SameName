$src = Split-Path $PSScriptRoot -Parent
$pkg = Get-Content (Join-Path $src 'package.json') -Raw | ConvertFrom-Json
$dest = Join-Path $env:USERPROFILE ".cursor\extensions\ifs-local.bb-pr-monitor-$($pkg.version)"

if (-not (Test-Path $src)) {
  Write-Error "Source not found: $src"
  exit 1
}

Get-ChildItem (Join-Path $env:USERPROFILE '.cursor\extensions') -Filter 'ifs-local.bb-pr-monitor-*' -ErrorAction SilentlyContinue |
  ForEach-Object { Remove-Item $_.FullName -Recurse -Force }

New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path (Join-Path $src '*') -Destination $dest -Recurse -Force

Write-Host "Synced extension to $dest"
Write-Host "Reload Cursor: Ctrl+Shift+P -> Developer: Reload Window"
