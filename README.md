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
  the decisions in `feedback/` retrain the classifier. "Not sure" picks the model scores under 0.5 (and
  any pick under 0.5 on a trial board) are held back from the review screen, with 1 in 5 sent as checks
  (`unsureMinScore`, `trialMinScore`, `heldBackCheckRate`). The review screen takes the oldest batches
  first, up to its "images at a time" setting, so a backlog can be worked through a screen at a time.
- Without a reviewer: with `autoReview.enabled` in `config.json`, each collect run records the model's
  own picks (`auto_review.mjs`: score >= `flagAt` flagged, >= `unsureAt` "not sure") for the review
  screen. Only your decisions on those become labels, and passed-over tiles count as negatives only
  under `negativeBelow`. `REVIEW_RUNBOOK.md` has the steps for a reviewer (any agent or person) instead.
- `TRANSITION.md`: the planned move of the review from Claude to Grok (status, steps, baseline).
- What you do on the page (the hide button, un-filter and Remove hash in the corner pop-up, list edits)
  is saved as `feedback/live-<day>.json` (MD5 and hash, the day but not the time) and counts like a
  review decision. For the hide button and un-filter it also names the thumbnail (board and file
  number): the collector fetches it, `model/score.py` embeds it, and it becomes a training row labelled
  with your decision. `tools/userscript_test/` runs the userscript end to end in Chromium with stand-ins for
  4chan and GitHub.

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
- `data/md5list.enc`: the owner's 4chan X MD5 filter (encrypted, since it shows what he filters), used
  only to measure how often his exact files come back and which list entries they match.
- `data/filters.txt`: accepted hashes. `candidates/`, `reviews/`, `feedback/`: one file per batch. Stored
  previews are dropped from batches decided more than `previewRetentionDays` (30) days ago, weekly
  (`tools/prune_previews.mjs`, `.github/workflows/prune-previews.yml`): they were 94% of `candidates/`.
- `data` branch (overwritten every run): collector state, unreviewed batches and `lists/hashes.txt`, the
  whole list as decided so far: `data/filters.txt`, accepted candidates, and your decisions in the browser
  (`feedback/live-<day>.json`: the hide button, un-filter and Remove hash; the
  latest decision on a hash wins). The collector treats that list as already filtered, and the userscript
  adds new entries from it every 6 hours, so every browser ends up with the same list. `state/history.jsonl`
  keeps one line per run (per-board counts and the model's numbers) for about a year, so trends survive
  the branch being overwritten. `DATA_DIR=data-branch node trend_report.mjs [--week] [--board pol]`
  shows whether exact reposts, near-copies and review work are changing over time.
- `training` branch: starter labels for the classifier (images encrypted).

## License

GPLv3.
