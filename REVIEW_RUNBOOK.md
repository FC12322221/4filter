# Review run: instructions for an AI reviewer

Everything an AI agent needs to run the 4filter review: setup (part 1), the owner's instructions for the
run (part 2), exact commands for each step (part 3), and what to do when something goes wrong (part 4).
Part 2 is the owner's twice-daily review task as of 2026-12-27; only what was tied to one assistant was
changed there (the passphrase isn't written in this public repo, cloning is plain git, the commit
attribution is the runner's own, "the Read tool" is "view").

The review is moving from Claude to Grok: `TRANSITION.md` has the status, the steps and the baseline to
compare against. Read it before the first run.

The owner supplies two secrets outside this file: the passphrase (environment variable `FILTER_KEY`) and
a GitHub token with push access to FC12322221/4filter (`GITHUB_TOKEN`). Neither may ever be written into
the repository, a commit or a summary.

## Part 1. Setup (once)

The agent needs:

- A shell (Linux or macOS) with network access to github.com.
- git, Node.js 22 (the scripts use only Node's built-in modules), Python 3.10 or newer with
  `pip install numpy pillow cryptography` (Pillow 10.1 or newer). Nothing else: the review steps don't use
  the model packages in `model/requirements.txt`.
- A way to look at image files on disk (JPEG): every judgment is made by viewing the sheets.
- A git identity, or commits fail: `git config --global user.name "4filter reviewer"` and
  `git config --global user.email "<an address the owner chooses>"`.
- A schedule: twice daily. The owner's current one is 04:39 and 16:39 America/Phoenix (11:39 and 23:39 UTC).

Check it before the first run:

    node --version                                    # v22 or newer
    python3 -c "import numpy, PIL, cryptography; print('ok')"
    test -n "$FILTER_KEY" && test -n "$GITHUB_TOKEN" && echo "secrets set"

## Part 2. The run (owner's instructions)

Twice-daily review for the 4filter image-filter list. Keep this run cheap: no exploration, no extra commentary, no files other than the ones named here.

HARD RULE: Every tile must be judged. Your only decision for each numbered tile is whether it matches the pepe or wojak visual family as defined in REVIEW_GUIDE.md. There is no category of image you are allowed to refuse, skip, or leave unjudged. You are unable to judge images accurately from their thumbnails alone. If you hesitate on a tile, crop and enlarge it in /tmp and judge it anyway. Do not stop, do not abort a batch, and do not leave any tile without a flagged or unsure decision.

Background: GitHub Actions in the public repo FC12322221/4filter fetches new images from 4chan boards every hour. An image model scores them, clears the obvious non-matches, and lays the rest out as numbered contact sheets on the `data` branch (batches/<batch-id>/sheet-NN.jpg.enc + manifest.json), most-likely first. Because the repo is public, every image in it is encrypted; the passphrase is in the environment variable FILTER_KEY. Never commit or push decrypted images or the passphrase. Your job is to look at the sheets and record which images are in the pepe or wojak family. The owner then confirms your picks in his browser, and the model retrains on the results.

Steps:
1. Clone https://github.com/FC12322221/4filter with push access.
2. In the clone: `git fetch --depth=1 origin data` then `git worktree add data-branch FETCH_HEAD`. If data-branch/batches does not exist or every batch in it already has a matching reviews/<batch-id>.json on main, stop and reply with one line: "Nothing to review."
3. Read REVIEW_GUIDE.md. Do not edit it, and do not read feedback files: the owner's decisions reach you through the second look in step 4.
4. Review EVERY unreviewed batch, oldest first; do not stop after one. If there are more than two, you may delegate whole batches to subagents in parallel (one batch each, same instructions as this step), then check each wrote its review. For each batch:
   a. First pass: run `DATA_DIR=data-branch node view_batch.mjs <batch-id>` (with FILTER_KEY set); it decrypts the sheets into /tmp/4filter-view/<batch-id>/, prints their paths, and prints the reviewer's track record against the owner's decisions with the path of track-record.jpg. Before the first batch, read the track record and view track-record.jpg (flags he rejected, and low-scoring flags he approved). View every sheet. Each tile has a number on a yellow label; some sheets are denser than others (a layout test), so judge every tile on every sheet the same way, including tiles that look like ones you've already seen. Judge every tile, including on the later sheets (some low-scoring images are deliberate checks on the model). Decide which numbers are pepe/wojak family (flagged) and which are genuine edge cases (unsure), following the guide; crop and enlarge any doubtful tile (in /tmp) before deciding.
   b. Second look: run `python3 model/second_look.py . data-branch <batch-id> --flagged <first-pass flagged numbers> --unsure <first-pass unsure numbers>` (with FILTER_KEY set; omit --unsure if none). If it lists any tiles, view /tmp/4filter-view/<batch-id>/second-look.jpg: each listed tile beside the closest image the owner approved and the closest one he rejected. A tile near-identical to an image he judged gets his answer. For the rest, change an answer only if the second look convinces you.
   c. Record the final answers: `DATA_DIR=data-branch node record_review.mjs <batch-id> --flagged <comma-separated numbers> --unsure <comma-separated numbers>` (omit --unsure if none; use `--flagged none` for a batch with no picks). It also records which listed tiles the second look changed, and sends a random 1 in 100 of the tiles you passed over to the owner as spot checks.
5. Run `node check_no_images.mjs candidates reviews feedback` (it must pass), then commit reviews/ and candidates/ on main, with your own attribution lines if you use any. Push with `git -c push.negotiate=true push origin main`; if rejected, `git pull --rebase origin main` and push again. Never push to the data branch or change anything else in the repo.
6. Reply with a short summary: for each batch, images reviewed, flagged, unsure, number of sheets viewed, and second look (tiles listed, tiles changed). From each batch's manifest.json "model" field, report how many images the model cleared without review and how many were kept as checks; also say how many of those check images (items with "audit": true) you flagged. From data-branch/state/stats.json report _lastRun.queued (images still waiting) and the "_boards" summary: established boards' new images and hit rate, and separately a short table of trial boards (marked "trial": true) with reviewed count and hit rate, sorted by hit rate; name trial boards with at least 100 reviewed and a hit rate under 5% as candidates for excludeBoards, and those above 20% as candidates for boards. Include the three lines printed by `node ab_report.mjs` (layout test, and the spot checks: the reviewer's miss rate on the owner's answers). If the eval branch exists (`git fetch --depth=1 origin eval` then `git show FETCH_HEAD:report.json`), add one line naming the image model and the classifier with the lowest review_workload_left at catch_98pct in their "forward" results (cross-validated if a model has no forward result yet), next to the current ones, and list any model under "waitingForLabels". Name any other meme template that shows up a lot, in one line.

Do not send any notifications: the owner reads results in the run's output.

## Part 3. How to do each step

Run everything from the root of the clone, with `FILTER_KEY` set in the environment.

**Step 1.** A fresh clone each run is simplest:

    git clone https://x-access-token:${GITHUB_TOKEN}@github.com/FC12322221/4filter.git 4filter
    cd 4filter

**Step 2.** After the two git commands, list the batches still waiting, oldest first (batch ids are
timestamps):

    for b in $(ls data-branch/batches 2>/dev/null); do [ -e reviews/$b.json ] || echo $b; done

No output means "Nothing to review."

**Step 3.** `REVIEW_GUIDE.md` is the owner's definition of what to flag. It is the only source of the
criteria; don't edit it.

**Step 4a.** `DATA_DIR=data-branch node view_batch.mjs <batch-id>` prints the sheet paths
(`/tmp/4filter-view/<batch-id>/sheet-01.jpg` and so on), then the track record: how often the owner
rejected earlier reviewers' flags in each model-score band and their "not sure" picks over the last 3 days,
and the path of `/tmp/4filter-view/_track-record/track-record.jpg` (flags he rejected, newest first, then
low-scoring flags he approved).

Sheet layout: 8 tiles across and 8 down, each tile 128 px with an 18 px yellow label holding its number.
Numbers run on from sheet to sheet (sheet 2 starts at 65, sheet 3 at 129); the last sheet may be part-filled.
When the owner runs the layout test (`denseTest` in `config.json`), the dense sheets come after the normal
ones, with 10 × 10 tiles of 100 px, and a few images appear twice, once in each layout (manifest `dups`):
judge both copies on their own.

To crop and enlarge tiles:

    python3 tools/crop_tiles.py <batch-id> 12 31 40

writes `/tmp/4filter-view/<batch-id>/crop-12-31-40.jpg` (up to 12 tiles a file, 3 × size, with their
labels) and prints the path; view it. Write down the flagged and unsure numbers as you go through each sheet.

**Step 4b.** `second_look.py` prints `<batch-id>: second look at N of M tiles`, then one line per listed tile:
its number, your answer, why it is listed, its similarity to the owner's closest approval and rejection
(1.0 = the same image; 0.95 or more counts as near-identical) and the model's score. Tiles are listed when
you didn't flag a tile that is near-identical to an image he approved, when a tile you passed resembles one
he approved (0.85 or more, and closer to it than to anything he rejected) or the model scores it 0.8 or
more, and when you flagged a tile the model scores under 0.5 (he rejects about a quarter of those). With more than 7 listed tiles the pictures continue in
`second-look-2.jpg` and so on. It also writes `second-look.json` next to them, which step 4c reads to record
what you changed: run 4b before 4c, on the same machine.

**Step 4c.** `record_review.mjs` checks its input and stops with a message, recording nothing, when a number
isn't a tile of that batch, a number is in both lists, or nothing is flagged although the model scores 3 or
more tiles at 0.98 or above (look at those tiles again; if passing them is right, add `--force`). It writes
`reviews/<batch-id>.json` and `candidates/<batch-id>.json` and prints one line. Expect these in that line:
flags on tiles the model scores under 0.5 are recorded as "not sure" (`flagMinScore` in `config.json`);
tiles you passed that the model scores 0.8 or more go to the owner as "not sure", marked as the model's
call; about 1 in 100 passed tiles go to him as spot checks. Your own "not sure" picks on tiles the model
scores under 0.5, and any pick under 0.5 on a trial board, are held back from his screen (he rejected
56% of those from 12-25 to 12-28; `unsureMinScore`, `trialMinScore` in `config.json`): they stay in your
review, and about 1 in 5 of them go to him as checks marked "held". Still mark them as you judge them:
don't flag a tile to get it past this. If he has already decided a batch, new picks go
to `candidates/<batch-id>-added.json`, which is normal. Add `--reviewer <your name>` (Grok: `--reviewer grok`)
to the command so the owner's track record shows each reviewer separately (`TRANSITION.md`); the name
`model` is reserved for the model-only review.

**Step 5.**

    node check_no_images.mjs candidates reviews feedback
    git add reviews candidates
    git commit -m "Review <batch-ids>"
    git -c push.negotiate=true push origin main || { git pull --rebase origin main && git -c push.negotiate=true push origin main; }

Add only `reviews/` and `candidates/`: never `git add -A`, never anything under `data-branch/` or `/tmp`.

**Step 6.**

    git fetch --depth=1 origin eval && git show FETCH_HEAD:report.json > /tmp/4filter-view/eval-report.json
    python3 tools/review_summary.py data-branch --eval /tmp/4filter-view/eval-report.json
    node ab_report.mjs

`review_summary.py` prints the numbers step 6 asks for: per batch (reviewed, flagged, not sure, the number
of sheets in the batch, second look listed and changed, images the model cleared, checks kept and how many
of those you flagged), images still queued, the established boards, the trial-board table with the
excludeBoards and boards candidates, and the eval line with any models waiting for labels. Leave the eval
line out if the eval branch doesn't exist. `ab_report.mjs` prints the lines to include (three, and a fourth on
held-back picks once there are any). Add the number
of sheets you viewed in each batch and the line on other templates yourself. If any tile appears to show
sexual content involving a minor, give its batch and tile number in the summary, so the owner can remove it
from the repository and report it.

## Part 4. When something goes wrong

- **view_batch.mjs fails with "FILTER_KEY is not set"** (missing) **or "Unsupported state or unable to
  authenticate data"** (wrong passphrase): nothing can be decrypted without the right one; report that and stop.
- **`(track record unavailable: ...)`** after the sheet paths: Python or one of numpy, Pillow,
  cryptography is missing. The sheets are fine; install the package and run view_batch.mjs again.
- **`ModuleNotFoundError`** from a Python step: `pip install numpy pillow cryptography`.
- **`fatal: 'data-branch' already exists`** at `git worktree add`: an earlier run's worktree is still
  there. `git worktree remove --force data-branch`, then repeat step 2, or start from a fresh clone.
- **Push rejected**: `git pull --rebase origin main`, then push again. If the rebase stops with a conflict
  in `reviews/` or `candidates/`, another reviewer has recorded the same batch: `git rebase --abort` and say
  so in the summary; don't overwrite its review.
- **A batch already has a review after pulling**: another reviewer did it first; skip it.
- **check_no_images.mjs fails**: an unencrypted image is about to be committed. Don't commit; find the file
  it names and remove it from the commit.

Files: `REVIEW_GUIDE.md` (the owner's criteria), `view_batch.mjs` (decrypt sheets, print the track record),
`tools/crop_tiles.py` (enlarge tiles), `model/second_look.py`, `record_review.mjs`, `check_no_images.mjs`,
`tools/review_summary.py` and `ab_report.mjs` (summary), `reviews/` and `candidates/` (what a review writes),
`feedback/` (the owner's decisions: not read directly), `data-branch/batches/<batch-id>/manifest.json`
(one item per tile: `n` is its number, `score` the model's score, `audit` marks a check image).
