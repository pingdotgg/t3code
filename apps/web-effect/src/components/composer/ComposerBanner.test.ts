import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { LimitRecoveryNotice } from "../../domain/composer/composerSchemas.ts";
import { limitRecoveryView, recoveryDeadlines } from "./ComposerBanner.ts";

const RESET = "2026-12-20T10:00:00.000Z";
const SNOOZED_UNTIL = "2026-12-20T12:00:00.000Z";

const notice = Schema.decodeSync(LimitRecoveryNotice)({
  runId: "run-1",
  errorCode: null,
  resetAt: RESET,
  isRetry: true,
  stoppedAt: "2026-12-20T09:00:00.000Z",
  settled: false,
  requestPending: false,
  snoozedUntil: SNOOZED_UNTIL,
  recovery: { runId: "run-1", resetAt: RESET, autoResume: true },
});

it("a snoozed retry resumes at the snooze, and waits to retry once that passes, as apps/web", () => {
  const at = (passed: ReadonlyArray<string>) => ({
    deadlines: recoveryDeadlines({ limitRecovery: notice, passedRecoveryDeadlines: passed }),
    view: limitRecoveryView(notice, passed),
  });
  // Both the reset and the later snooze are watched.
  assert.deepStrictEqual(at([]).deadlines, [RESET, SNOOZED_UNTIL]);
  const afterReset = at([RESET]);
  assert.strictEqual(afterReset.view.displayAt, SNOOZED_UNTIL);
  assert.isFalse(afterReset.view.displayPassed);
  assert.deepStrictEqual(afterReset.deadlines, [SNOOZED_UNTIL]);
  const afterSnooze = at([RESET, SNOOZED_UNTIL]);
  assert.isTrue(afterSnooze.view.displayPassed);
  assert.deepStrictEqual(afterSnooze.deadlines, []);
});
