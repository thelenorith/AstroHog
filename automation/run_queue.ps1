<#
.SYNOPSIS
  Run run_mosaic.ps1 sequentially over <Root>\<AxB>\<target> directories (each containing accept\).
  Refuses to start when PixInsight or another heavy process is running or CPU load is high. PowerShell 5.1.
#>
param(
  [Parameter(Mandatory)][string]$Root,
  [int]$TimeoutMin = 180,
  [string]$Like = '*',             # only targets whose full path matches this -like pattern
  [switch]$Resume,
  [string]$VizierServer = '',
  [string]$PixInsight = '',
  [string[]]$HeavyProcesses = @('PixInsight', 'ffmpeg', 'HandBrake', 'HandBrakeCLI', 'blender', 'MSBuild', 'devenv'),
  [int]$MaxCpuPercent = 70
)
$ErrorActionPreference = 'Stop'
$busy = @(Get-Process -Name $HeavyProcesses -ErrorAction SilentlyContinue)
if ($busy.Count) { Write-Output ("REFUSED heavy process running: " + (($busy | Select-Object -ExpandProperty Name -Unique) -join ',')); exit 1 }
$load = (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average
if ($load -gt $MaxCpuPercent) { Write-Output "REFUSED cpu load $load% > $MaxCpuPercent%"; exit 1 }

$targets = @(Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^\d+x\d+$' } |
  ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Directory } |
  Where-Object { (Test-Path -LiteralPath (Join-Path $_.FullName 'accept')) -and ($_.FullName -like $Like) } | Sort-Object FullName)
if (-not $targets.Count) { Write-Output "REFUSED no <AxB>\<target>\accept directories under $Root"; exit 1 }

$one = Join-Path $PSScriptRoot 'run_mosaic.ps1'
$bad = 0; $lines = @()
foreach ($t in $targets) {
  $a = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $one, '-TargetDir', $t.FullName, '-TimeoutMin', $TimeoutMin)
  if ($Resume) { $a += '-Resume' }
  if ($VizierServer) { $a += @('-VizierServer', $VizierServer) }
  if ($PixInsight) { $a += @('-PixInsight', $PixInsight) }
  $line = (& powershell.exe @a | Select-Object -Last 1)
  if ($LASTEXITCODE -ne 0) { $bad++ }
  Write-Output $line; $lines += $line
}
[IO.File]::WriteAllLines((Join-Path $Root 'queue-summary.txt'), [string[]]$lines)
Write-Output ("QUEUE done {0} target(s), {1} failed" -f $targets.Count, $bad)
if ($bad) { exit 1 } else { exit 0 }
