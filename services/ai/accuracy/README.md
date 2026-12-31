# Accuracy checks against hand counts

The AI's confidence scores are a ranking, not a measurement. To say how accurate it is, we need drawing
sets with a count someone did by hand. That pairing is what lives here: one PDF (kept out of the repo)
and one small answer key per drawing set.

## Write an answer key

One JSON file per drawing set, named after it, next to this README:

```json
{
  "name": "Sunbury Elementary, E-series rev 2",
  "note": "counted by Matt, 2026-11-20, 4 sheets",
  "counts": { "receptacle": 42, "gfci": 6, "troffer": 58, "junction": 9 },
  "perSheet": { "E-101": { "receptacle": 20, "junction": 4 } },
  "tolerance": { "troffer": 1 }
}
```

- `counts` is the whole set, by item kind. Kinds are the ones the app uses: `receptacle`, `gfci`, `switch`,
  `troffer`, `highbay`, `can`, `exit_sign`, `junction`, `panel`, `disconnect`, `data`, `fire_alarm`, `other`.
- `perSheet` is optional, by sheet number, for when only one sheet was counted.
- `tolerance` is optional: a count within this many of the key still counts as a match (useful where the
  hand count itself is arguable, such as fixtures on a demolition sheet).

Count what an estimator would price. Leave out anything on an enlarged or demolition plan, since the AI
lists those separately and keeps them out of totals.

## Run a check

```bash
cd services/ai
python -m breeze_ai.cli score-pdf /path/to/plans.pdf accuracy/sunbury.json         # analyze, then score
python -m breeze_ai.cli analyze /path/to/plans.pdf --out /tmp/r.json               # or in two steps
python -m breeze_ai.cli score /tmp/r.json accuracy/sunbury.json --json
```

The exit code is 1 when the AI got a kind wrong **and** was confident about it, so a check can run in CI.

## Reading the result

```
Sunbury Elementary, E-series rev 2
  accuracy 94.2%, flagged 67% of its misses
  ok receptacle     found    42  key    42  +0
   ? troffer        found    55  key    58  -3  (flagged for review)
  !! junction       found    13  key     9  +4
  WRONG AND CONFIDENT: junction — these reach the estimate without a warning
```

- **accuracy** is 1 minus the total counting error over the total in the key.
- **flagged** is the share of the kinds it got wrong that it had already marked for review. A wrong count
  the AI flagged costs the estimator a check; a wrong count it was confident about is the one that reaches
  a customer, so those are listed on their own.

## What we have so far

Only the synthetic test drawing (`tests/make_fixture.py`), which the harness scores at 100%. That proves
the harness, not the AI. Real sets are needed for real numbers: four or five sets with hand counts, ideally
a mix of CAD exports and scans, and one fire alarm or low-voltage set.

Keep the PDFs out of the repository. Put them on the server next to the keys, or pass the path on the
command line.

## Keys from the app's signed-off takeoffs

Every signed-off takeoff is a hand-checked count. On a signed-off takeoff, **Download checked counts** saves a key in
this exact shape (counts by item kind; removed lines count as zero, lengths are left out). Score the AI against it:

    python -m breeze_ai.cli score-pdf drawing.pdf drawing-answer-key.json

The app also keeps a running record of these, on the AI Takeoff page ("How the AI did on your signed-off takeoffs").
New lines of a kind the AI has been more than 10% off on before get a "worth a count" note in review.
This does not retrain a model: it measures, and it warns where the AI has been wrong before.
