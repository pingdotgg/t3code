import { assert, it } from "@effect/vitest";

import { gateOf } from "./DesktopSignInStep.ts";

const fresh = {
  auth: { status: "signed-out" as const, account: null },
  checked: { done: false, denied: false },
  skipped: false,
  methods: ["github" as const, "email" as const],
  likely: [],
  busy: false,
  attempt: 0,
  passed: false,
};

// apps/web DesktopSignInStep: only a fresh desktop install signed out of an allowed Connect sees it.
it("offers sign-in only on a fresh, signed-out desktop install with a way to sign in", () => {
  assert.strictEqual(gateOf(fresh, true, true), "show");
  // Clerk still loading shows its likely rows, disabled.
  assert.strictEqual(gateOf({ ...fresh, auth: null, methods: null }, true, true), "show");
  assert.strictEqual(gateOf({ ...fresh, checked: null }, true, true), "wait");

  assert.strictEqual(gateOf(fresh, false, true), "pass");
  assert.strictEqual(gateOf(fresh, true, false), "pass");
  assert.strictEqual(gateOf({ ...fresh, skipped: true }, true, true), "pass");
  assert.strictEqual(
    gateOf({ ...fresh, checked: { done: true, denied: false } }, true, true),
    "pass",
  );
  assert.strictEqual(
    gateOf({ ...fresh, checked: { done: false, denied: true } }, true, true),
    "pass",
  );
  for (const status of ["signed-in", "failed", "disabled"] as const) {
    assert.strictEqual(gateOf({ ...fresh, auth: { status, account: null } }, true, true), "pass");
  }
  assert.strictEqual(gateOf({ ...fresh, methods: [] }, true, true), "pass");
});
