# 4filter

A userscript and a small pipeline for filtering recurring images on 4chan by perceptual hash.

- **`userscript/4filter.user.js`** hides images whose 16×16 average hash is within a Hamming
  distance of a hash on your list, and has a review screen for adding new hashes from this repo.
- **`collect.mjs`** runs every hour in GitHub Actions (`.github/workflows/collect.yml`). It reads
  4chan's read-only JSON API at one request per second, skips images already seen or already on the
  list, hashes the rest exactly as the userscript does (same canvas code, in Firefox), and queues
  them for review. **`model/score.py`** then clears the obvious non-matches with a small classifier
  on image embeddings and lays the rest out as numbered contact sheets on the `data` branch.
- Contact sheets are reviewed (`record_review.mjs`), the picks are confirmed in the userscript, and
  the decisions in `feedback/` retrain the classifier.
- **Live model** (userscript setting, off by default): thumbnails that aren't on the list are judged in
  the browser by the collector's image model (mobileclip_s0, via onnxruntime-web, vendored in
  `userscript/vendor/`) and a small classifier `model/live_export.py` trains on every label and
  publishes as `live/model.json` on the data branch. It blurs, or hides, what it thinks is pepe/wojak;
  your ✓/✗ on its calls are saved as `feedback/live-<day>.json` (embeddings, no images, the day but not
  the time) and train it. The image model runs in a background worker when the page allows one (else on
  the page), only when an image needs judging, and is unloaded after two idle minutes; downloaded files
  are checked against their SHA-256; images judged before are re-scored from cached embeddings when the
  classifier changes. `tools/live_test/` runs it end to end in Chromium with stand-ins for 4chan, GitHub
  and the models, and also tests the review screen.

## Encryption

This repository is public, so every image it stores is encrypted: contact sheets as whole files
(`*.jpg.enc`) and stored previews as `enc1:` strings, with AES-256-GCM and a key derived from a
passphrase (`lib/secret.mjs`, `model/secret.py`, and the userscript use the same format). The
workflows get the passphrase from the `FILTER_KEY` Actions secret, and `check_no_images.mjs` refuses
to publish anything unencrypted. To look at a batch locally:

    FILTER_KEY=... DATA_DIR=data-branch node view_batch.mjs <batch-id>

Hashes, embeddings, board/thread numbers and review decisions are stored in the clear.

## Layout

- `config.json`: boards, Hamming distance, images per run, model settings. `boards` are the established
  boards; with `trialAllWorksafe`, every other work-safe board is on trial (at most `trialCapPerRun`
  images per run reach review) until it's added to `boards` or to `excludeBoards`. Adult boards are
  never added automatically. Board scanning stops after `scanBudgetMinutes` and resumes next run.
- `data/filters.txt`: accepted hashes. `candidates/`, `reviews/`, `feedback/`: one file per batch. Stored
  previews are dropped from batches decided more than `previewRetentionDays` (30) days ago, weekly
  (`tools/prune_previews.mjs`, `.github/workflows/prune-previews.yml`): they were 94% of `candidates/`.
- `data` branch (overwritten every run): collector state, unreviewed batches and `lists/hashes.txt`, the
  whole list as decided so far: `data/filters.txt`, accepted candidates, and your decisions in the browser
  (`feedback/live-<day>.json`: the hide button, un-filter, Remove hash and ✓/✗ on live-model calls; the
  latest decision on a hash wins). The collector treats that list as already filtered, and the userscript
  adds new entries from it every 6 hours, so every browser ends up with the same list. `state/history.jsonl`
  keeps one line per run (per-board counts and the model's numbers) for about a year, so trends survive
  the branch being overwritten. `DATA_DIR=data-branch node trend_report.mjs [--week] [--board pol]`
  shows whether exact reposts, near-copies and review work are changing over time.
- `training` branch: starter labels for the classifier (images encrypted).

## License

GPLv3.
