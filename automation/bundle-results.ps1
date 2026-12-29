<#
.SYNOPSIS
  Zip what the AstroHog runs already produced. Runs nothing.
  Per target: everything under <Root>\<AxB>\<target>\astrohog-out (logs, result.json, summary.json, mosaic FITS), plus machine.txt.
  Run from the extraction root or pass -Root. PowerShell 5.1+. Output: <Root>\astrohog-results-<stamp>.zip
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File bundle-results.ps1 -Root D:\mosaics
#>
param([string]$Root = (Get-Location).Path)
$ErrorActionPreference = 'Stop'
if (-not (Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^\d+x\d+$' })) {
  $sub = Get-ChildItem -LiteralPath $Root -Directory | Where-Object { Get-ChildItem -LiteralPath $_.FullName -Directory | Where-Object { $_.Name -match '^\d+x\d+$' } } | Select-Object -First 1
  if ($sub) { $Root = $sub.FullName }
}
Write-Output "Root: $Root"
# Stage on the same volume as the data so files are hard-linked, not copied (fallback: copy).
$stage = Join-Path $Root ('.bundle-stage-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$n = 0
try {
  Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^\d+x\d+$' } | ForEach-Object {
    Get-ChildItem -LiteralPath $_.FullName -Directory | ForEach-Object {
      $o = Join-Path $_.FullName 'astrohog-out'
      if (-not (Test-Path -LiteralPath $o)) { return }
      $top = $_.Parent.Name
      Get-ChildItem -LiteralPath $o -Recurse -File | ForEach-Object {
        $dest = Join-Path $stage ($top + '\' + (Split-Path (Split-Path $o -Parent) -Leaf) + '\' + $_.FullName.Substring($o.Length).TrimStart('\'))
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        try { New-Item -ItemType HardLink -Path $dest -Target $_.FullName | Out-Null } catch { Copy-Item -LiteralPath $_.FullName -Destination $dest }
        $n++
      }
    }
  }
  if (-not $n) { throw "no astrohog-out files found under $Root" }
  @("CPU: " + (Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name),
    "RAM GB: " + [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB,1),
    "GPU: " + ((Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join '; '),
    "OS: " + (Get-CimInstance Win32_OperatingSystem).Caption) | Set-Content -LiteralPath (Join-Path $stage 'machine.txt') -Encoding UTF8
  $zip = Join-Path $Root ("astrohog-results-{0}.zip" -f (Get-Date -Format 'yyyyMMdd-HHmm'))
  # Explicit top-level names (no "./" prefix, so Explorer opens it). tar.exe writes zip64; Compress-Archive breaks above 2 GB.
  $names = @(Get-ChildItem -LiteralPath $stage | ForEach-Object { $_.Name })
  Push-Location $stage
  try { & tar.exe -a -c -f $zip @names } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }
  Write-Output "Results bundle: $zip ($n files)"
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
