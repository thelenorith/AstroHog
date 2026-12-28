<#
.SYNOPSIS
  Run the AstroHog mosaic pipeline headless on one target directory.
.DESCRIPTION
  <TargetDir> must contain accept\ (FITS/XISF lights + master calibration files).
  Output: <TargetDir>\astrohog-project (script project), <TargetDir>\astrohog-out (logs, result.json, final mosaic).
  Prints one result line; exit 0 on success, 1 otherwise. PowerShell 5.1.
#>
param(
  [Parameter(Mandatory)][string]$TargetDir,
  [int]$TimeoutMin = 180,
  [switch]$Resume,                 # continue an existing astrohog-project (completed outputs are reused)
  [switch]$NoLock,                 # caller already handles the desktop lock
  [string]$PixInsight = 'C:\Program Files\PixInsight\bin\PixInsight.exe',
  [string]$DesktopLock = 'C:\Users\thele\source\_claude\tools\screenlock.ps1',
  [string]$VizierServer = '',      # e.g. https://vizier.cfa.harvard.edu/ when the CDS default is down (404)
  [int]$InstanceId = 91
)
$ErrorActionPreference = 'Stop'
$script:t0 = Get-Date
function Fail($msg, $status = 'FAILED') { Write-Output ("{0} {1} {2}" -f $status, $TargetDir, $msg); exit 1 }

$jsPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'AstroHogMosaicPipeline.js'
if (-not (Test-Path -LiteralPath $PixInsight)) { Fail "PixInsight not found: $PixInsight" }
if (-not (Test-Path -LiteralPath $jsPath)) { Fail "script not found: $jsPath" }
if (-not (Test-Path -LiteralPath $TargetDir)) { Fail "target directory not found" }
$target = (Resolve-Path -LiteralPath $TargetDir).Path.TrimEnd('\')
$TargetDir = $target
$accept = Join-Path $target 'accept'
if (-not (Test-Path -LiteralPath $accept)) { Fail "no accept\ directory" }
$project = Join-Path $target 'astrohog-project'
$out = Join-Path $target 'astrohog-out'
if ((Test-Path -LiteralPath (Join-Path $project 'astrohog-project.json')) -and -not $Resume) { Fail "astrohog-project exists; use -Resume or remove it" }
if (Get-Process PixInsight -ErrorAction SilentlyContinue) { Fail "another PixInsight.exe is running" }
New-Item -ItemType Directory -Force -Path $project, $out | Out-Null
$resultPath = Join-Path $out 'result.json'
# -Resume with nothing saved to resume means: run fresh.
if ($Resume -and -not (Test-Path -LiteralPath (Join-Path $project 'astrohog-project.json'))) { $Resume = [switch]$false }
Remove-Item -LiteralPath $resultPath -ErrorAction SilentlyContinue

# Desktop lock (PixInsight opens windows even in automation mode). Called in-process so the owner id stays stable.
$locked = $false
if (-not $NoLock -and (Test-Path -LiteralPath $DesktopLock)) {
  if (-not $env:CLAUDE_SESSION_ID) { $env:CLAUDE_SESSION_ID = "astrohog-$PID" }   # stable lock owner for acquire and release
  $r = & $DesktopLock acquire "AstroHog PixInsight run $(Split-Path $target -Leaf)" -TtlMinutes ($TimeoutMin + 15)
  if ($LASTEXITCODE -eq 2) { Fail "desktop lock busy: $r" }
  $locked = $true
}

$timedOut = $false; $exitCode = $null; $p = $null; $argsFile = $null
try {
  $argsFile = Join-Path $env:TEMP ("astrohog-args-{0}.json" -f [guid]::NewGuid().ToString('N'))
  $json = [ordered]@{ inputDir = $accept.Replace('\','/'); projectDir = $project.Replace('\','/'); resultPath = $resultPath.Replace('\','/'); resume = [bool]$Resume; vizierServer = $VizierServer } | ConvertTo-Json
  [IO.File]::WriteAllText($argsFile, $json, (New-Object Text.UTF8Encoding($false)))   # no BOM
  $runArg = '"-r={0},{1}"' -f $jsPath.Replace('\','/'), $argsFile.Replace('\','/')
  $argList = @('--automation-mode', "-n=$InstanceId", '--no-focus-stealing', $runArg, '--force-exit')
  $p = Start-Process -FilePath $PixInsight -ArgumentList $argList -PassThru -WindowStyle Minimized `
        -RedirectStandardOutput (Join-Path $out 'pixinsight-stdout.txt') -RedirectStandardError (Join-Path $out 'pixinsight-stderr.txt')
  $null = $p.Handle   # cache handle so ExitCode is readable (PS 5.1)
  if (-not $p.WaitForExit([int]($TimeoutMin * 60 * 1000))) {
    $timedOut = $true
    & taskkill.exe /PID $p.Id /T /F | Out-Null
    $null = $p.WaitForExit(30000)
  }
  $exitCode = $p.ExitCode
}
finally {
  if ($p -and -not $p.HasExited) { & taskkill.exe /PID $p.Id /T /F | Out-Null }
  if ($argsFile) { Remove-Item -LiteralPath $argsFile -ErrorAction SilentlyContinue }
  if ($locked) { & $DesktopLock release | Out-Null }
}

# collect logs and result
$logs = Join-Path $project 'logs'
if (Test-Path -LiteralPath $logs) { Copy-Item -LiteralPath $logs -Destination $out -Recurse -Force }
$res = $null
if (Test-Path -LiteralPath $resultPath) { try { $res = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { } }
$status = 'FAILED'; $detail = ''
if ($timedOut) { $status = 'TIMEOUT'; $detail = "killed after $TimeoutMin min" }
elseif (-not $res) { $detail = "no result.json (script aborted before reporting; PixInsight exit $exitCode)" }
elseif ($res.status -ne 'success') { $detail = ("" + $res.error).Split("`n")[0] }
else {
  $copied = @()
  foreach ($m in @($res.mosaic)) {
    if ($m.path -and (Test-Path -LiteralPath $m.path)) { Copy-Item -LiteralPath $m.path -Destination $out -Force; $copied += (Join-Path $out (Split-Path $m.path -Leaf)) }
  }
  if ($copied.Count) { $status = 'SUCCESS'; $detail = ($copied -join '; ') } else { $detail = 'success reported but no mosaic file found' }
}
# A half-built project (earlier run died before panels were solved) cannot be resumed: wipe it and run fresh once.
if ($Resume -and $status -eq 'FAILED' -and $detail -match 'No saved project to resume|Cannot read solved panel metadata') {
  Move-Item -LiteralPath (Join-Path $out 'logs') (Join-Path $out ('logs-failed-resume-' + (Get-Date -Format 'HHmmss'))) -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $project -Recurse -Force
  $fresh = @{ TargetDir = $target; TimeoutMin = $TimeoutMin; PixInsight = $PixInsight; DesktopLock = $DesktopLock; VizierServer = $VizierServer; InstanceId = $InstanceId }
  if ($NoLock) { $fresh.NoLock = $true }
  & $PSCommandPath @fresh
  exit $LASTEXITCODE
}
$secs = [int]((Get-Date) - $script:t0).TotalSeconds
$summary = [ordered]@{ status = $status; target = $target; wallSeconds = $secs; timeoutMin = $TimeoutMin; timedOut = $timedOut; piExitCode = $exitCode; detail = $detail; script = $res }
[IO.File]::WriteAllText((Join-Path $out 'summary.json'), ($summary | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
Write-Output ("{0} {1} {2}s {3}" -f $status, $target, $secs, $detail)
if ($status -eq 'SUCCESS') { exit 0 } else { exit 1 }
