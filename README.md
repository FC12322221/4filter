# 4filter

A userscript and a small pipeline for filtering recurring images on 4chan by perceptual hash.

- **`userscript/4filter.user.js`** hides images whose hash is close to one on your list, and has a review
  screen for adding new hashes from this repo. Two hashes are in use while the list moves from one to the
  other (see "The move to the new hash" below): the old 16×16 average hash (within 15 of 256 bits) and the
  new one, a PDQ-style DCT hash of the thumbnail's own pixels (`lib/hash2.mjs`, within 32 of 256 bits).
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

## The move to the new hash

The old hash is crude: measured on 1,085 old-hash matches whose source image was known, 24% were a
clearly different picture (39% at distance 5-8, 60% at 13-15). The new hash kept 95% of same-picture
matches and 0.4% of different ones at its cut-off of 32. Every old hash ("legacy") moves to the new list
once an image it stands for is known, and keeps filtering as before until then:

- automatically: old hashes from images accepted in review (the collector has their image), your ×
  presses (the image you pressed it on), and an old-hash match on a file in your 4chan X MD5 filter
  (`data/md5list.enc`) at old distance 4 or less (`md5ListMoveDistance`);
- with your OK: any other old-hash match is put in `transfers/pending.json` on the `data` branch, one image
  per old hash, shown in the userscript's "Old hashes waiting" screen. Old-hash matches the userscript sees
  while you browse wait on the same screen (marked "here", shown first, kept on that computer only), so
  Transfer in the corner pop-up is only a shortcut. "Wrong" keeps the old hash and waits for its next match.
- from archives: each run looks up about 30 files from your MD5 list by MD5 on desuarchive.org (the one
  archive that answered searches and served thumbnails from GitHub Actions in a 2026-12-29 test; 4plebs,
  archived.moe and thebarchive sent Cloudflare challenges, palanq and b4k refused thumbnails). A found
  thumbnail counts like an image the collector saw: an old hash within 4 moves, one at 5-15 waits for your
  OK. `state/archive_lookup.json` is keyed by a keyed hash of each MD5, so it doesn't show your list.

A near-flat image (quality under `newHashMinQuality`, 50) never matches by the new hash, so its old hash
stays. The `data` branch has `lists/hashes.txt` (old hashes still live), `lists/hashes2.txt` (the new list),
`lists/transferred.txt` ("old new" pairs: the userscript drops an old hash once its new one is on its
list), `lists/legacy-archive.txt` and `data/legacy-archive.txt` on main (every old hash, moved or not,
including the 812 that were only in the owner's browser on 2026-12-29),
`transfers/progress.json` (counts by how they moved, waiting for you, not matched yet) and, after 60
days, `transfers/unseen.txt` (old hashes no image has matched, for you to decide on). The collector
treats a match by either as already filtered. Nothing trains on old-hash matches.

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
  to move old hashes that closely match one of his files to the new hash, and to measure how often his
  exact files come back. It never adds anything to the list or trains the model.
- `data/filters.txt`: accepted hashes. `candidates/`, `reviews/`, `feedback/`: one file per batch. Stored
  previews are dropped from batches decided more than `previewRetentionDays` (30) days ago, weekly
  (`tools/prune_previews.mjs`, `.github/workflows/prune-previews.yml`): they were 94% of `candidates/`.
- `data` branch (overwritten every run): collector state, unreviewed batches and the lists (above):
  `lists/hashes.txt` is the old-hash part of the whole list as decided so far: `data/filters.txt`, accepted candidates, and your decisions in the browser
  (`feedback/live-<day>.json`: the hide button, un-filter and Remove hash; the
  latest decision on a hash wins). The collector treats that list as already filtered, and the userscript
  adds new entries from it every 6 hours, so every browser ends up with the same list. `state/history.jsonl`
  keeps one line per run (per-board counts and the model's numbers) for about a year, so trends survive
  the branch being overwritten. `DATA_DIR=data-branch node trend_report.mjs [--week] [--board pol]`
  shows whether exact reposts, near-copies and review work are changing over time.
- `training` branch: starter labels for the classifier (images encrypted).

## License

GPLv3.
