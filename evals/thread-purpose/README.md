# Thread purpose

The school show replay checks when a question about the playbill turns into work that displaces a pending piano rental decision.

From `evals/`, run `pnpm thread-purpose --out runs/purpose`. The shared Jev service must be listening on `~/.t3/purpose-jev.sock`. It supplies the credential. Each case sends three requests to Jev 1.13.0 at the account rate. A full run sends nine requests.

Use `--case tradeoffs` to select one case, `--model jev-1.13.0` to specify the deployed model and `--baseline runs/purpose/results.json` to compare an earlier run. Give the new run a different output directory.

Add synthetic requests to `cases.ts` and name the turn and expected decision. The correct decision must meet the production confidence threshold in at least two samples.
