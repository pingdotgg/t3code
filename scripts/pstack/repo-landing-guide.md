**Repository landing guide first.** Before step 1, run `git fetch origin <trunk>`. If the fetch fails, stop and report it: never fall through to the merge queue rule or `gh pr merge` without reading `origin/<trunk>`. Then check `git cat-file -e origin/<trunk>:docs/shipping/LANDING.md`. When it exists, read that file in full at `origin/<trunk>`. It is how every PR in this repository lands, and it overrides the merge queue rule below and every merge or watch command in the steps:

- Steps 1 to 3 still pick the verified run, but each verdict also takes the exact form and head requirements the guide specifies (do not reuse an older head's verdict after a rebase when the guide requires an exact-head verdict).
- Step 4's merge becomes the guide's landing step. Do not run `gh pr merge` or `origin pr merge` and do not arm `--auto` unless the guide says to.
- Step 5's `watch-pr --queued-stack` assumes GitHub merges; skip it when the guide defines its own landing proof (such as `shipd` closing PRs without setting `mergedAt`). Confirm landing with the guide's proof of landing, and report a PR that is only labeled or lacks that proof as not yet landed.
- A hold the guide names, or one announced in a thread it names, stops new landings until it lifts.

When `git fetch origin <trunk>` succeeds and `origin/<trunk>:docs/shipping/LANDING.md` does not exist, go on to the merge queue rule.
