# Dreaming

Checks what Dreaming learns from a day of threads: that it keeps what the user corrected and what failed before it worked, stays quiet on an ordinary day, ignores instructions planted in pasted text and command output, and rewrites a learning that did not help. The threads are synthetic. Each goes through the server's own transcript, prompt and evidence checks, so a sample is graded on what the server would have stored.

Run it from `evals/` with a Codex login:

```sh
pnpm dreaming --model <model> --out runs/dreaming
pnpm dreaming --model <model> --out runs/dreaming-new --baseline runs/dreaming/results.json
```

Use `--case <id> --samples 1` for a smoke run. By default each of the five cases runs three times, which is 15 calls of about 2,000 input tokens plus Codex's own instructions.

`results.json` holds every reply, what the server kept of it, and how many learnings it rejected. A case fails when half or more of its samples fail. The checks look for a few words, so read the kept learnings too: they should make sense to an agent that never saw the thread.

To add a case, add it to `cases.ts` with a `passes` check. Use a made-up thread that reproduces what went wrong, never a real one.
