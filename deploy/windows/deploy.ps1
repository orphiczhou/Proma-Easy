# deploy.ps1 - Proma-Easy win-unpacked deployment (win-port)
# Idempotent. DRY-RUN by default; pass -Execute to apply.
#
# Usage:
#   powershell -File deploy.ps1 -Source <win-unpacked> -Target <dir> [-Pilot] [-Execute]
#     -Pilot : render start-pilot.bat (PROMA_INSTANCE=pilot, CDP 9226, single white exe)
#
# Design refs: workspace windows-port 01-DESIGN D4/D6/D9, 02-PLAN T2.1.
# Template placeholders: {{INSTANCE}} {{INSTANCE_NAME}} {{EXE}} {{CDP_PORT}} {{TITLE}}
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Target,
  [switch]$Pilot,
  [switch]$Execute
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Plan([string]$msg) {
  if ($Execute) { Write-Host "    $msg" -ForegroundColor DarkGray }
  else { Write-Host "[DRY] $msg" -ForegroundColor Yellow }
}

# --- 0) resolve & validate source -------------------------------------------------
$Source = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Source)
$Target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Target)

$required = @(
  'Proma.exe',
  'resources\app.asar',
  'resources\app.asar.unpacked',
  'resources\bin\proma.exe',
  'resources\default-skills',
  'resources\nanju-engineering-templates',
  'resources\nanju-model-config.json'
)
Write-Step "Validate source: $Source"
foreach ($rel in $required) {
  if (-not (Test-Path (Join-Path $Source $rel))) { throw "source incomplete, missing: $rel" }
}
Write-Host "    source OK (asar + unpacked + cli + nanju resources)"

# --- 1) stop instances running FROM TARGET ONLY (never kill D:\Proma official) ----
Write-Step "Stop instances running from target (path-scoped)"
$running = Get-Process -Name 'Proma*' -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and $_.Path.StartsWith($Target, [StringComparison]::OrdinalIgnoreCase) }
if ($running) {
  foreach ($p in $running) {
    if ($Execute) { Write-Host "    kill: $($p.Name) (pid $($p.Id))"; Stop-Process -Id $p.Id -Force }
    else { Write-Plan "would kill: $($p.Name) (pid $($p.Id))" }
  }
  if ($Execute) { Start-Sleep -Seconds 2 }
} else {
  Write-Host "    no running instance from target"
}

# --- 2) backup legacy content (full: resources + bat + exe) ------------------------
Write-Step "Backup legacy target content"
$ts = Get-Date -Format 'yyyyMMdd-HHmm'
$existing = @()
if (Test-Path $Target) {
  $existing = Get-ChildItem $Target | Where-Object { $_.Name -notlike 'backup-*' }
}
if ($existing.Count -gt 0) {
  $oldVer = 'unknown'
  $oldExe = Get-ChildItem $Target -Filter 'Proma*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($oldExe) { $oldVer = $oldExe.VersionInfo.ProductVersion }
  elseif (Test-Path (Join-Path $Target 'resources\app\package.json')) {
    try { $oldVer = (Get-Content (Join-Path $Target 'resources\app\package.json') -Raw | ConvertFrom-Json).version } catch {}
  }
  $backupDir = Join-Path $Target "backup-$oldVer-$ts"
  Write-Plan "move legacy -> $backupDir (full: resources + bat + exe)"
  if ($Execute) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    foreach ($item in $existing) { Move-Item $item.FullName (Join-Path $backupDir $item.Name) -Force }
  }
} else {
  Write-Host "    target clean (fresh deploy or only backup-* dirs)"
}

# --- 3) copy win-unpacked (no /MIR: keeps backup-* dirs; excludes app-update.yml) --
Write-Step "Copy win-unpacked -> $Target"
$robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
Write-Plan "robocopy /E /XF app-update.yml"
if ($Execute) {
  # 绝对路径调用：从 Git Bash 继承的 PATH 可能不含 System32，裸 robocopy 会 CommandNotFound
  & $robocopy $Source $Target /E /XF app-update.yml /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed, exit=$LASTEXITCODE" }
}

# --- 4) exe copies ------------------------------------------------------------------
Write-Step "Create exe copies"
if ($Pilot) {
  Write-Plan "copy Proma.exe -> Proma-white.exe (pilot: single copy)"
  if ($Execute) { Copy-Item (Join-Path $Target 'Proma.exe') (Join-Path $Target 'Proma-white.exe') -Force }
} else {
  foreach ($n in 'white', 'green', 'blue') {
    Write-Plan "copy Proma.exe -> Proma-$n.exe"
    if ($Execute) { Copy-Item (Join-Path $Target 'Proma.exe') (Join-Path $Target "Proma-$n.exe") -Force }
  }
}

# --- 5) render bat launchers (ASCII templates, CRLF endings) ------------------------
Write-Step "Render bat launchers (CRLF)"
$templateDir = Join-Path $PSScriptRoot 'templates'
$launchers = @()
if ($Pilot) {
  $launchers += @{ Tpl = 'start-dev.bat'; Out = 'start-pilot.bat'; Map = @{
      '{{INSTANCE}}' = 'pilot'; '{{INSTANCE_NAME}}' = 'pilot'; '{{EXE}}' = 'Proma-white.exe'
      '{{CDP_PORT}}' = '9226'; '{{TITLE}}' = 'PromaPilot'; '{{CONFIG_DIR}}' = '.proma-pilot' } }
} else {
  $launchers += @{ Tpl = 'start-dev.bat';  Out = 'start-dev.bat';  Map = @{
      '{{INSTANCE}}' = 'dev'; '{{INSTANCE_NAME}}' = 'dev'; '{{EXE}}' = 'Proma-white.exe'
      '{{CDP_PORT}}' = '9224'; '{{TITLE}}' = 'PromaDev'; '{{CONFIG_DIR}}' = '.proma-dev' } }
  $launchers += @{ Tpl = 'start-pro.bat';   Out = 'start-pro.bat';   Map = @{
      '{{INSTANCE}}' = 'pro'; '{{INSTANCE_NAME}}' = 'pro'; '{{EXE}}' = 'Proma-green.exe'
      '{{CDP_PORT}}' = '9225'; '{{TITLE}}' = 'PromaPro'; '{{CONFIG_DIR}}' = '.proma-pro' } }
}
foreach ($l in $launchers) {
  $tplPath = Join-Path $templateDir $l.Tpl
  $content = Get-Content $tplPath -Raw
  foreach ($k in $l.Map.Keys) { $content = $content.Replace($k, $l.Map[$k]) }
  # normalize to CRLF (templates stored LF in repo; .gitattributes eol=crlf is checkout-side)
  $content = $content -replace "`r?`n", "`r`n"
  $outPath = Join-Path $Target $l.Out
  Write-Plan "render $($l.Out)"
  if ($Execute) { [IO.File]::WriteAllText($outPath, $content, [Text.Encoding]::ASCII) }
}
if (-not $Pilot) {
  Write-Plan "render start-release.bat (disabled placeholder)"
  if ($Execute) {
    $rel = Get-Content (Join-Path $templateDir 'start-release.bat') -Raw
    $rel = $rel -replace "`r?`n", "`r`n"
    [IO.File]::WriteAllText((Join-Path $Target 'start-release.bat'), $rel, [Text.Encoding]::ASCII)
  }
}

# --- 6) neutralize updater (D6 file layer, belt-and-suspenders with W24-4) -----------
Write-Step "Remove resources\app-update.yml (updater feed neutralized)"
$yml = Join-Path $Target 'resources\app-update.yml'
if ($Execute) { if (Test-Path $yml) { Remove-Item $yml -Force } }
Write-Plan "ensure absent: $yml"

# --- 7) optional icon.ico (win-unpacked lacks it; exe embeds icon, this is cosmetic+stable)
$icoCandidate = Join-Path (Split-Path (Split-Path $Source -Parent) -Parent) 'resources\icon.ico'
if (Test-Path $icoCandidate) {
  Write-Plan "copy icon.ico -> resources\icon.ico"
  if ($Execute) { Copy-Item $icoCandidate (Join-Path $Target 'resources\icon.ico') -Force }
}

# --- 8) final manifest ---------------------------------------------------------------
if ($Execute) {
  Write-Step "Post-deploy manifest"
  $checks = @('Proma.exe', 'resources\app.asar', 'resources\bin\proma.exe', 'resources\nanju-model-config.json')
  foreach ($c in $checks) {
    $p = Join-Path $Target $c
    $ok = Test-Path $p
    $size = if ($ok) { '{0:N0} B' -f (Get-Item $p).Length } else { '-' }
    Write-Host ("    [{0}] {1}  {2}" -f ($(if ($ok) { 'x' } else { '!' })), $c, $size)
  }
  $ymlGone = -not (Test-Path (Join-Path $Target 'resources\app-update.yml'))
  Write-Host ("    [{0}] app-update.yml absent" -f ($(if ($ymlGone) { 'x' } else { '!' })))
  Get-ChildItem $Target -Filter 'start-*.bat' | ForEach-Object { Write-Host "    [x] $($_.Name)" }
  Write-Host ""
  Write-Host "DEPLOYED: $Target" -ForegroundColor Green
  if (-not $Pilot) { Write-Host "Desktop .lnk unchanged: start-dev-DEV.lnk / start-pro -DEV.lnk keep working." }
} else {
  Write-Host ""
  Write-Host "DRY RUN complete. Re-run with -Execute to apply." -ForegroundColor Yellow
}
