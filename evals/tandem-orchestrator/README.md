# tandem-orchestrator

Checks the rules Tandem's live session gives the fast model that decides what live speech means
(`apps/server/src/desktopControl/TandemRules.ts`). It runs the shipped chat, decision source and
session on the Claude or Codex the machine is signed in to, so it needs no API key and uses the
subscription.

```sh
pnpm tandem-orchestrator --out runs/<name>                     # one question per case, graded
pnpm tandem-orchestrator --live --out runs/<name> --samples 4  # a script spoken to a whole session
```

- `--model <id>`: `claude-haiku-5-5` (default), or a Codex model such as `gpt-6-luna`.
- `--case <ids>`, `--samples <n>` (3).
- `--live` feeds words at 150 a minute, as the pill does. Its bubbles only write down what they were
  told, and the decision engine is off. It prints what happened for each line, the time from the
  word that settles a request to its action, and requests per minute of speech. A person reads the
  result; one run of the script takes about 100 seconds.

A full run of the cases is about 40 short requests and a live run about 40 per sample. The words
in `cases.ts` are made up. Never put real speech there.
