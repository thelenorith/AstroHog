<#
.SYNOPSIS
  Run AstroHog headless over every <AxB>\<target>\accept in the zip extraction root, then bundle logs.
  Run from the extraction root (or pass -Root). PowerShell 5.1+. Safe to re-run: use -Resume to continue.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File <bundle>\automation\run-all.ps1 -Root D:\mosaics
#>
param(
  [string]$Root = (Get-Location).Path,
  [int]$TimeoutMin = 360,
  [string]$Like = '*',
  [switch]$Resume,
  [switch]$BundleOnly,               # skip running; just zip what is already in each astrohog-out
  [string]$VizierServer = '',        # set e.g. https://vizier.cfa.harvard.edu/ if the CDS default returns 404
  [string]$PixInsight = 'C:\Program Files\PixInsight\bin\PixInsight.exe',
  [int]$MaxCpuPercent = 100          # desktop: do not refuse on CPU load
)
$ErrorActionPreference = 'Stop'
# The zip extracts to "<Root>\AstroHog mosaic script\<AxB>"; accept either level.
if (-not (Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^\d+x\d+$' })) {
  $sub = Get-ChildItem -LiteralPath $Root -Directory | Where-Object { Get-ChildItem -LiteralPath $_.FullName -Directory | Where-Object { $_.Name -match '^\d+x\d+$' } } | Select-Object -First 1
  if ($sub) { $Root = $sub.FullName }
}
Write-Output "Root: $Root"
$a = @{ Root = $Root; TimeoutMin = $TimeoutMin; Like = $Like; PixInsight = $PixInsight; MaxCpuPercent = $MaxCpuPercent }
if ($Resume) { $a.Resume = $true }
if ($VizierServer) { $a.VizierServer = $VizierServer }
$code = 0
if (-not $BundleOnly) {
  & (Join-Path $PSScriptRoot 'run_queue.ps1') @a
  $code = $LASTEXITCODE
}

# Bundle logs and the output images (MasterLight_*.fits, any size) per target.
$stage = Join-Path $env:TEMP ("astrohog-results-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^\d+x\d+$' } | ForEach-Object {
  Get-ChildItem -LiteralPath $_.FullName -Directory | ForEach-Object {
    $o = Join-Path $_.FullName 'astrohog-out'
    if (Test-Path -LiteralPath $o) {
      $d = Join-Path $stage ($_.Parent.Name + '\' + $_.Name)
      New-Item -ItemType Directory -Force -Path $d | Out-Null
      Get-ChildItem -LiteralPath $o -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($o.Length).TrimStart('\'); $dest = Join-Path $d $rel
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        Copy-Item -LiteralPath $_.FullName -Destination $dest
      }
    }
  }
}
$hw = Join-Path $stage 'machine.txt'
@("CPU: " + (Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name),
  "RAM GB: " + [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB,1),
  "GPU: " + ((Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join '; '),
  "OS: " + (Get-CimInstance Win32_OperatingSystem).Caption) | Set-Content -LiteralPath $hw -Encoding UTF8
$zip = Join-Path $Root ("astrohog-results-{0}.zip" -f (Get-Date -Format 'yyyyMMdd-HHmm'))
# tar.exe (bsdtar, in Windows 10+) writes zip64; Compress-Archive fails above 2 GB.
& tar.exe -a -c -f $zip -C $stage .
if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }
Remove-Item -LiteralPath $stage -Recurse -Force
Write-Output "Results bundle: $zip"
exit $code
