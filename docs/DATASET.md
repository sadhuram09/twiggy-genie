# Dataset Handling

**The official Twiggy Genie v1 dataset is not committed to this repository**, because redistribution permission hasn't been established (decisions D16 and D37).

## Acquire it reproducibly

```bash
pnpm dataset:fetch    # download (only if needed), verify, extract
pnpm dataset:verify   # verify local files only; no network
```

**Manifest:** `scripts/dataset/manifest.json`. It records:
- the official source URL
- the archive's byte size and SHA-256 (`c05d33d4…5ce5c68f`)
- the SHA-256 of each of the six extracted files

**Guarantees**, implemented in `scripts/dataset/dataset.ts` and tested in `tests/unit/dataset.test.ts`:
- Every byte written is verified against the manifest before it is written.
- A downloaded archive with the wrong hash is rejected, and nothing is written.
- Writes are atomic: a temp file followed by a rename.
- **Existing files are never overwritten.** A present file that matches is reported as `verified`. A present file that *differs* aborts the run with an explanation; you must move it yourself.
- ZIP entries can't escape the extraction directory.
- Re-running is idempotent.

**Layout after a fetch** (all git-ignored):

```
data/twiggy_genie_v1.zip
data/raw/twiggy_genie_v1/{README.md, restaurants.json, restaurants.csv, dishes.json, dishes.csv, intents.json}
```

## Research audit (R01)

The R01 audit script (`research/scripts/audit_dataset.py`, standard library only) and its JSON outputs embed dataset text verbatim. The script quotes the 13 intent template sentences, and the outputs include profiles and expectations. So all of them stay **local and git-ignored** until redistribution is confirmed. The published R01 reports (`research/R01_*.md`) contain only aggregate findings and short identifiers.

## Authoritative source

The JSON files are the authoritative source (D08). The original ids (`R001`–`R120`, `D0001`–`D3000`) are preserved everywhere.
