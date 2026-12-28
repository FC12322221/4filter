# Moving the review from Claude to Grok

**Status: planned, not started.** (Update this line when it changes, with the date.)

On 2026-12-27 the owner decided to move the twice-daily review of the contact sheets from Claude
(Anthropic) to Grok (xAI). He will make the switch after the two one-off Claude reports below have come
back. Until he says so, Claude's twice-daily review keeps running unchanged. This file is the shared
record of the move for every future run, Claude's or Grok's: read it before changing anything about the
review, and update it when something here changes.

## Timeline

| When | What |
|---|---|
| 2026-12-28 22:35 UTC (15:35 Phoenix) | Claude one-off task "Report on the 3-day new-hash measurement" reports to the owner |
| 2026-12-29 18:35 UTC (11:35 Phoenix) | Claude one-off task "Report padded vs cropped image model" reports to the owner |
| After both, when the owner says so | The switch (checklist below) |

Both reports go to the owner's Claude conversation in which they were set up; in his list of scheduled
tasks, a one-off that has run is shown as finished.

## What still runs on Claude

- Scheduled task **"4filter review (twice daily)"**: 04:39 and 16:39 America/Phoenix (11:39 and 23:39 UTC).
  Its instructions are part 2 of `REVIEW_RUNBOOK.md`.
- The two one-off reports above.

Nothing else: collecting, scoring, training, the daily model evaluation and the data branch run in GitHub
Actions (`.github/workflows/`), and the review screen is the userscript in the owner's browser.

## The switch, step by step

1. Set up Grok's environment as in part 1 of `REVIEW_RUNBOOK.md`: the `FILTER_KEY` passphrase and a GitHub
   token with push access to FC12322221/4filter (both from the owner, never written into the repo), a git
   identity, git, Node 22, Python 3 with numpy, Pillow and cryptography, a way to view image files, and a
   twice-daily schedule.
2. Optional dry run: follow `REVIEW_RUNBOOK.md` but stop before the push in step 5. A run that pushes is a
   real review: its picks go to the owner's review screen.
3. First real Grok run. Record with `--reviewer grok` (part 3, step 4c) so its batches can be told apart.
4. Switch off Claude's "4filter review (twice daily)", with the owner's approval: he can turn it off in his
   list of scheduled tasks, or tell a Claude session to. Disable it rather than delete it: deleting can erase
   its run history. Until it is off, whichever reviewer runs first takes the waiting batches.
5. Change the status line at the top of this file to "done", with the date.
6. After a few days, compare (next section).

## Comparing reviewers

    python3 model/reviewer_brief.py . --by-day --days 10

prints one line per day and reviewer: the share of the reviewer's flags, "not sure" picks and all picks
that the owner rejected (his decisions on the review screen; spot checks and the model's own routed picks
left out). The track record that `view_batch.mjs` prints before every review also splits by reviewer once
more than one appears in its 3-day window. Misses: the spot-check line of `node ab_report.mjs` (passed-over
tiles sent to the owner, and how many he said were pepe/wojak).

Baseline: Claude's reviews (reviewer "not named"), as printed by that command on 2026-12-27:

| Day | Flags rejected | "Not sure" rejected | All picks rejected |
|---|---|---|---|
| 2026-12-17 | 1/52 (1.9%) | 0/5 (0.0%) | 1/57 (1.8%) |
| 2026-12-18 | 5/190 (2.6%) | 0/9 (0.0%) | 5/199 (2.5%) |
| 2026-12-19 | 78/3364 (2.3%) | 36/173 (20.8%) | 114/3537 (3.2%) |
| 2026-12-20 | 10/754 (1.3%) | 11/71 (15.5%) | 21/825 (2.5%) |
| 2026-12-21 | 23/814 (2.8%) | 8/35 (22.9%) | 31/849 (3.7%) |
| 2026-12-22 | 16/675 (2.4%) | 18/66 (27.3%) | 34/741 (4.6%) |
| 2026-12-23 | 18/744 (2.4%) | 21/73 (28.8%) | 39/817 (4.8%) |
| 2026-12-24 | 10/692 (1.4%) | 15/70 (21.4%) | 25/762 (3.3%) |
| 2026-12-25 | 45/738 (6.1%) | 40/87 (46.0%) | 85/825 (10.3%) |
| 2026-12-26 | 60/792 (7.6%) | 54/117 (46.2%) | 114/909 (12.5%) |
| 2026-12-27 | 16/343 (4.7%) | 41/79 (51.9%) | 57/422 (13.5%) |

The rise starts with the first batches after sorting moved to mobileclip_b at a 99% catch rate (commit
926d78f, 2026-12-25 01:57): a timing match, not an established cause. In the owner's decisions of 12-25 to
12-27 (the first days whose picks carry the model's score) he rejected about 27% of flags the model scored
under 0.5 and 1% of those scored 0.8 or more. Spot checks to
2026-12-27: 23 decided by the owner, 0 of them pepe/wojak. Days with few batches (12-17, 12-18) carry little
weight. The 12-27 numbers cover the batches decided by then.

## Changes made on 2026-12-27

So they aren't redone or mistaken for something older:

- The track record before each review (`model/reviewer_brief.py`, run by `view_batch.mjs`), with the split
  by reviewer and `--by-day`.
- `model/second_look.py` also lists flags the model scores under 0.5, and `record_review.mjs` records those
  flags as "not sure" (`flagMinScore` in `config.json`; 0 turns it off). `record_review.mjs` takes
  `--reviewer <name>`.
- Model-only review (`auto_review.mjs`, `autoReview` in `config.json`, `enabled: false`): built and left off.
  The owner wants an AI reviewer, not the model alone. Whether to remove the code is undecided.
  `maxTrainingUnsure` went from 2000 to 6000 with it.
- `REVIEW_RUNBOOK.md` (everything a reviewer needs; tested end to end on a real batch, all but the push),
  `tools/crop_tiles.py`, `tools/review_summary.py`.
- Claude's scheduled review prompt, edited with the owner's approval: view the track record before the
  first batch; commit attribution from the session.

## Changes made on 2026-12-28

- Userscript 2.8.0: when 4chan no longer has a full-size image, the review-screen hover and the corner
  pop-up hover use an archive's copy (boards per archive from 4chan X's `archives.json`).
- After the owner's complaint about the false-positive rate (12-28: 68 of 438 picks rejected, 15.5%), a
  backtest on his decisions of 12-25 to 12-28 (81 batches, 2,834 picks; 358 rejected, 12.6%): he rejected
  208 of the 373 picks that were the reviewer's own "not sure" on a tile the model scores under 0.5, or any
  pick under 0.5 on a trial board (56%), against 150 of the other 2,461 (6.1%, 5.1% to 7.1% a day). Those
  373 also held 165 of his 2,476 approvals (6.7%). `record_review.mjs` now holds such picks back from his
  screen (`unsureMinScore`, `trialMinScore` in `config.json`; 0 turns a rule off); they stay in the review
  as "not sure" (no label; near-copies can come back), and 1 in 5 (`heldBackCheckRate`) still go to him as
  checks marked `held`, left off unless he clicks them. `ab_report.mjs` prints a fourth line on those checks:
  how many held-back picks he says were pepe/wojak, i.e. what holding them back misses. A small logistic
  model on the low-score picks (score, "not sure", similarity to his earlier answers and to the earlier
  picks he judged), trained on the days before and tested on the next, held back about as well as the plain
  "not sure under 0.5" rule on 12-27 (123 held: 71 rejections, 52 approvals; rule: 120, 69, 51) and a little
  better on 12-28 (55 held: 42, 13; rule: 60, 40, 20). Not enough to justify it, so the plain rule was kept.
- The flags under 0.5 on established boards are still sent as "not sure": he accepted 78% of them. They are
  most of what remains of the rejections (85 of the 150 in the backtest).
- Userscript 2.9.0: the review screen shows whole batches, oldest first, up to `reviewChunk` images (setting,
  default 1000; 0 = all), and Accept saves only those; "Next batches" shows the next screen. Clicks on
  batches not on the screen are kept. Held-back checks have their own group.
- `trend_report.mjs` no longer counts spot checks (or held-back checks) as flagged picks.
- Comparing reviewers: from 12-29 the "not sure" columns of `reviewer_brief.py` cover only the picks that
  reach the owner; held-back picks aren't decided by him, so they don't count for or against a reviewer.
- Claude's scheduled review prompt and part 2 of `REVIEW_RUNBOOK.md`, with the owner's approval: the HARD
  RULE's last clause now reads "do not leave any tile without a decision" (was "without a flagged or unsure
  decision", which read literally told the reviewer to flag or mark "not sure" every tile).
- Same, step 6: "Include the lines printed by `node ab_report.mjs`" (was "the three lines"), so the summary
  also carries the fourth line on held-back picks once there are any.

## Rules the owner has set

- `REVIEW_GUIDE.md` is his: never edit it without his explicit permission.
- His scheduled tasks are changed only with his explicit approval.
- Review runs send no notifications; he reads their output.
- The passphrase and tokens never go into the repository, a commit or a summary.

## Open

- Remove the model-only review code? (Off; the owner hasn't decided.)
