// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { expect, it } from "vite-plus/test";
import {
  cleanMatchingCheckout,
  decidePullRequestAutoFix,
  initialAutoFix,
} from "./pullRequestAutoFixDecision.ts";

const headSha = "a".repeat(40);
const failure = {
  state: initialAutoFix,
  headSha,
  checks: [{ status: "failure" }],
  busy: false,
  completedAt: null,
  now: 1000,
  checkoutMatches: true,
} as const;
it("never starts a fix on pending, busy, mismatched or unknown heads", () => {
  for (const patch of [
    { busy: true },
    { checkoutMatches: false },
    { headSha: undefined },
    { checks: [] },
    { checks: [...failure.checks, { status: "pending" }] },
    { checks: [{ status: "action-required" }] },
  ] as const)
    expect(decidePullRequestAutoFix({ ...failure, ...patch })).toBe(initialAutoFix);
  const clean = "# branch.oid " + headSha + "\n# branch.head main\n";
  expect(cleanMatchingCheckout(clean, "main", headSha)).toBe(true);
  expect(cleanMatchingCheckout(clean + "? file\n", "main", headSha)).toBe(false);
  expect(cleanMatchingCheckout(clean, "topic", headSha)).toBe(false);
  expect(cleanMatchingCheckout(clean, "main", "b".repeat(40))).toBe(false);
});
it("handles each head once, allows host lag and pauses on no push", () => {
  const state = decidePullRequestAutoFix(failure);
  expect(state).toMatchObject({ attempts: 1, status: "fixing", lastHandledHeadSha: headSha });
  expect(decidePullRequestAutoFix({ ...failure, state, completedAt: 2000, now: 62000 })).toBe(
    state,
  );
  const paused = decidePullRequestAutoFix({ ...failure, state, completedAt: 2000, now: 62001 });
  expect(paused.status).toBe("no-push");
  expect(decidePullRequestAutoFix({ ...failure, state: paused, headSha: "b".repeat(40) })).toBe(
    paused,
  );
});
it("limits consecutive fixes and re-arms on green", () => {
  let state = initialAutoFix;
  for (const letter of ["a", "b", "c", "d"])
    state = decidePullRequestAutoFix({ ...failure, state, headSha: letter.repeat(40) });
  expect(state).toMatchObject({ status: "attempt-limit", attempts: 3 });
  expect(decidePullRequestAutoFix({ ...failure, state, checks: [{ status: "success" }] })).toEqual(
    initialAutoFix,
  );
});
