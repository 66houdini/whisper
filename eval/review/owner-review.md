# Owner review (M7)

2026-12-16, before any scoring:

- **WER segments** (`eval/data/segments/*.ref.txt`, seconds 180–300 of each new recording): the owner
  listened against the audio and made no corrections to the drafted references.
- **Questions** (`eval/data/questions.json`): the owner reviewed the 15-question sample in
  `questions-sample.md` and asked for no changes or removals.
- **Accents and recording quality:** not reported; the corpus keeps the unconfirmed readers marked as
  unconfirmed.

The commit that adds this file freezes the corpus, segments and questions. Every score in
`docs/m7-evaluation.md` is computed from this state.

## Faithfulness labels (2026-12-18)

The owner reviewed `eval/review/faithfulness-labels.md` and replied "Labels stand": no changes to the 15 labels.
