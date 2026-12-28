# Findings (2026-12-27 laptop runs and desktop bundle astrohog-results-20261227-1834)

Laptop: i5-5200U, 2C/4T, 11.9 GB, no GPU. Desktop: machine.txt missing from its bundle (hardware unknown).

| Target | Laptop | Desktop (bundle) |
|---|---|---|
| 1x2 Sea Life Sh2-129 | success | success |
| 1x2 Triangulum M33 | success, 4331 s | success |
| 1x2 SNR G116.9+00.2 | success, 2940 s | success |
| 1x3 Question Mark (mono, laptop trimmed to 15 lights/panel/filter) | success, 1127 s | mosaic completed (log ends "FINAL RGBSHO MASTER SET READY"); no result.json in bundle |
| 2x3 LDN457 | FAILED (photometry) | LOST: bundle zip is truncated, see below |
| 4x4, 2x5, 2x6, 4x6, 4x8 | not run (too big for laptop) | LOST: bundle zip is truncated, see below |

Bundle zip astrohog-results-20261227-1834.zip is corrupt: 7z reports "Headers Error ... data after end of archive" (3.1 GB readable, ~980 MB tail), and the entry list stops inside 1x3 Question Mark (after MasterLight_HOO.fits). Every target sorted after it (2x3 onward) and machine.txt are missing, so the desktop failures' logs were not received. Likely cause: bundle written with Compress-Archive (fails above 2 GB); fixed in e2e9299 by using tar.exe (zip64).

## LDN457 (laptop): "Photometry failed for R, G, B"
1. Every adjacent panel edge (P1/P2 ... P5/P6, per filter) logs "Rejected photometry edge ... too few reliable, spatially distributed stars".
2. The retry (3x3 and 5x5 sample areas) accepts 34 to 53 stars per pair (e.g. detected 844/844, matched 89, accepted 53).
3. All three filters fail, so the stage stops: "Partial filter mosaics retained; common crop and color masters withheld."
Cause not yet traced in code; looks like a star-poor dusty field vs the script's min-star threshold, not a hardware limit. Needs the desktop LDN457 run to confirm.

## Other observations
- Desktop logs contain mojibake in output lines (UTF-8 read as cp1252); not seen in the laptop LDN457 log. Cosmetic.
- CDS VizieR returned 404 on 2026-12-27; Harvard mirror worked (`-VizierServer`). Script has no fallback.
- Desktop ran from `C:\tmp` (paths in its logs).
