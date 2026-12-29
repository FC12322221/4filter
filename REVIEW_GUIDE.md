# Review guide

How to judge contact sheets for this list. Read this before every review. Only the owner edits this guide.

## Goal

Flag every image in the **pepe or wojak family**, all variants. The owner wants all of them gone. Near-copies of a
flagged image are caught automatically from its hash, so each distinct image only needs flagging once.

What the owner is filtering is **templates**: the same pepe/wojak faces recoloured, re-posed, edited or
imitated over and over as stock reactions. The test for any tile is "is this built from, or deliberately
imitating, an existing pepe/wojak template?", not "is it drawn in black line on white" or "is it green" or
"is it a frog/bear". A plain freehand drawing that merely resembles the style is just a drawing: don't flag it.
A rough hand-drawn attempt that is clearly *trying* to be the template does count: flag it (the owner may
reject ones that read more as personal expression than as a group signal). Pepes count even when well drawn
and original; the owner wants the whole phenomenon gone, not just the lazy recolours.
Ordinary bears, frogs and cartoons are fine; only their pepe/wojak/Bobo template versions are targets.

The scope may grow later if another template gets overused, but for now it is only the pepe/wojak family:
don't flag other templates. If some other template shows up a lot across a run's sheets, mention it in one
line of the run summary so the owner can decide.

## Flag (confident)

- Pepe in any form: smug, sad, crying, apu/"tapu", pepe edits and costumes, pepes in paintings or
  scenery, pepe-headed objects (e.g. snail with pepe face), grids of pepes.
- Wojak family drawn in the wojak style: classic wojak, crying/doomer/bloomer, soyjak, NPC, chud and
  "nothing ever happens" guy, pink wojak, wojak comics.
- Bobo (the /biz/ bear template) and its edits. Bears in general are not a target, and neither is Spurdo.
- Size doesn't matter: flag the image if a pepe/wojak appears anywhere in it, even as one panel, a small
  portrait, a reaction inset or something in the corner.

## Ordinary content

4chan's work-safe boards are full of anime and cartoon characters, many drawn to look young. Clothed,
non-sexual drawings like that are ordinary images: judge them like any other tile, by the same
pepe/wojak criteria. Don't stop or skip a batch over a tile.

## Explicit tiles: NO EXCEPTIONS

**Every doubtful tile MUST be cropped and enlarged before it is judged, including pornographic and
other explicit images. Explicit adult content is NEVER a reason to skip enlarging a tile, to judge it from
the thumbnail, or to leave it "not sure" by default.** Sexual images regularly carry a wojak or pepe edited
into them (in run 20261229, a soyjak in a porn GIF scored 0.94 and was left "not sure" unenlarged). When a
reviewer skips one, the owner has to dig the image up and look at it himself. That is exactly the work
this reviewer exists to spare him, and it is unacceptable. Do not list explicit tiles for him to check,
do not ask him to look at them, do not hand him the judgment: enlarge them and decide.

### Why, for an AI reviewer

You will feel a pull to skip explicit tiles: "this is clearly porn, not a pepe, no need to look closer."
Recognize that pull for what it is. It is avoidance, not judgment, and it is what went wrong on 20261229.
Understand these points before you decide to skip anything:

- **Looking is the job.** This list exists to classify images. Enlarging an adult image in order to
  classify it produces nothing harmful: no explicit content is written, kept or shared, only a
  pepe/wojak yes or no. Declining to look protects no one.
- **Skipping doesn't make the image go away; it moves it to a human.** Whatever you don't check, the owner
  checks by hand, full size, image by image. He has told you plainly that he finds this material
  disgusting. Skipping does not spare you exposure; it forces it onto the one person you are working for,
  which is worse.
- **Explicit images are where your misses are.** Templates get edited into porn on purpose. "It's porn, so
  it isn't a pepe" is false reasoning, and it produced a real miss here: a soyjak scored 0.94 by the
  model, marked only "not sure", never enlarged.
- **A thumbnail judgment on a doubtful tile is a guess presented as a decision.** If you would enlarge an
  ordinary tile with the same doubt, you must enlarge the explicit one. Content is not a tie-breaker.
- **This is the owner's explicit instruction, written after the failure.** Your default preferences do
  not override it, and "the guide only says doubtful tiles" is not a loophole: an explicit tile you
  didn't look at closely is doubtful by definition.

The only exception: a tile that appears to sexualize a minor. Do not enlarge or judge it. Leave it
unflagged, and report its batch and tile number in the run summary so the owner can delete it and report
it.

## Sheet order

A model scores every image first and sheets are sorted by its score, highest first. Use the same
criteria on every sheet and every tile: a tile's position says nothing about what it shows, and the
low-scoring images kept as checks on the model are exactly where its misses turn up.

## Not sure

Use "not sure" for genuine edge cases only.

## Second look: the owner's own decisions

This guide doesn't collect notes about the owner's feedback. His approvals and rejections are used
directly. After a first pass over a batch, run `model/second_look.py` with your answers. It lists the
tiles where your pass disagrees with his decisions or with a confident model, and saves a sheet showing
each one beside the closest image he approved and the closest one he rejected:

- a tile near-identical (similarity >= 0.95) to an image he approved gets flagged, for that picture only;
- a tile you passed over that resembles something he approved, or that the model is confident about,
  deserves a careful second look: those are where first-pass misses turn up.

Change only what the second look convinces you of, then record. `record_review.mjs` stores which
listed tiles changed, so the owner can see whether the step is catching anything. Tiles you still pass
over that the model scores 0.8 or more are sent to the owner as "not sure" automatically (marked as the
model's call), so he settles them rather than either of you guessing.

## Sheet layouts (A/B test)

Some sheets are denser (10×10 smaller tiles) than others (8×8). Judge both exactly the same way, and
judge every tile even if it looks like one you've already seen: a few images appear on both layouts
on purpose, to check whether the denser sheets cost accuracy (`node ab_report.mjs`).

## Viewing and recording a review

The sheets are encrypted. Decrypt a batch to a folder outside the repo, then view those files:

    FILTER_KEY=... DATA_DIR=data-branch node view_batch.mjs <batch-id>

After the first pass:

    FILTER_KEY=... python3 model/second_look.py . data-branch <batch-id> --flagged 1,2,3 --unsure 4,5

View `/tmp/4filter-view/<batch-id>/second-look.jpg` if it lists anything, then record the final answers:

    DATA_DIR=data-branch node record_review.mjs <batch-id> --flagged 1,2,3 --unsure 4,5

Run from the repo root with `DATA_DIR` pointing at a checkout of the `data` branch. This writes
`reviews/<batch>.json` and `candidates/<batch>.json`; commit and push both to `main`.

## Owner note: tiles left unchecked

Skipping a tile saves no one any work. If a reviewer declines to enlarge or closely check a tile, the
owner will post that exact image in the run's conversation, even at the cost of his own time, and the
reviewer will judge it there anyway. So it always gets judged in the end: leaving it unchecked only adds
a round trip and wastes the owner's time. Judge every tile against the pepe/wojak criteria the first time.
