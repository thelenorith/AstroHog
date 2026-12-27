# Headless automation (fork only, not for upstream)

Branch `claude/automation` adds one delimited block to `AstroHogMosaicPipeline.js`
("HEADLESS AUTOMATION", just above the final `new PipelineDialog`) plus `automation/*.ps1`.
Without an args file the script behaves exactly like upstream (dialog opens).

## How it works

- Entry: first script argument ending in `.json` (`PixInsight -r=<script>,<args.json>`, read via
  `Runtime.jsArguments`) or env var `ASTROHOG_AUTOMATION`.
- args.json: `{inputDir, projectDir, resultPath, resume, vizierServer}` (`vizierServer` optional, writes
  `ImageSolver/solver/vizierServer`).
- Flow: `discoverFiles(inputDir)` -> `dialog.addInputFiles(files, null, inputDir)` (same path as the
  "add folder" button, so lights vs. masters are classified by the script itself) -> `scanAndSave()` ->
  `runProcessingPlan()` (which continues into `runMosaics`).
- Modal policy, verified by probe on PixInsight 1.9.6 with `--automation-mode`: a `MessageBox` returns its
  FIRST listed button immediately. That already matches the wanted policy: confirm-run = Yes, build without
  preview = Yes, "finish without these panels" (listed No, Yes) = No, so the run fails.
- Custom `Dialog.execute()` blocks forever in automation mode (probed), and `MessageBox`/`Dialog` prototypes
  cannot be overridden, so the call sites are stubbed in the automation block: `previewFraming` (skipped),
  `askForOmission` (withhold = fail), `PipelineDialog.prototype.reviewSubframes` (pre-stack Blink answers as the
  60 s "proceed through bad images" timeout: skip flagged lights). Settings forced: auto-Blink off,
  proceed-through-bad-images on, auto-open finished masters off (RAM).
- A run with omitted panels or quality-excluded groups is reported as failed (partial mosaic rejected).
- `result.json`: status running|success|failed, error, PixInsight version, script version, input file count,
  timings, mosaic output paths. Written at start (status running) and in `finally`.
- Termination: PixInsight exits through `--force-exit`; the wrapper additionally kills the process tree on timeout.

## Test result: 1x2 Sea Life Sh2-129 B150 (v0.9.17, PixInsight 1.9.6.0, i5-5200U 2 cores, 12 GB)

- Run 1 (fresh): scan found 34 files (30 lights + 4 masters, classified by the script), both panels calibrated,
  registered and integrated in about 50 min, then the mosaic SOLVE step failed: `Catalog error (TYCHO-2): HTTP 404`
  (3152 s wall). Cause is environmental: on 2026-12-27 `https://vizier.cds.unistra.fr/viz-bin/asu-tsv` (the default
  server in the ImageSolver settings) answered 404 to every query, even a trivial curl one; the Harvard mirror
  answered 200. Not an AstroHog bug.
- Run 2 (`-Resume -VizierServer https://vizier.cfa.harvard.edu/`): completed panels reused, mosaic built,
  SUCCESS in 468 s, `MasterLight_R/G/B/RGB.fits` (RGB 522 MB), state COMPLETE, no omitted panels.
  Fresh end-to-end is therefore about 50 min + 8 min, measured across two runs, not one uninterrupted run.
- Observations: AstroHog needs network for catalogs (no offline fallback; resume reuses finished panels);
  headless behavior depends on MessageBox button order in the script; any new custom modal dialog upstream
  must be stubbed in the automation block.

## Wrappers

- `automation/run_mosaic.ps1 <targetDir> [-TimeoutMin 180] [-Resume] [-NoLock]`: expects `<targetDir>\accept`.
  Project in `<targetDir>\astrohog-project`; logs, `result.json`, `summary.json`, PI stdout/stderr and the final
  mosaic land in `<targetDir>\astrohog-out`. Takes the desktop lock for the run. One result line, exit 0/1.
- `automation/run_queue.ps1 <root> [-Like pattern] [-TimeoutMin N] [-Resume]`: loops `<root>\<AxB>\<target>`
  sequentially; refuses to start if PixInsight/heavy processes run or CPU load is above 70%.
