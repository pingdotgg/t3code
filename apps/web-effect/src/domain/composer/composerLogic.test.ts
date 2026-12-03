import { assert, it } from "@effect/vitest";

import {
  activeTrigger,
  menuEmptyState,
  triggerKey,
  triggerStateAfterCaretMove,
  triggerStateAfterEdit,
} from "./composerLogic.ts";

const open = (
  text: string,
  state: { dismissedTrigger: string | null; caretClosedTrigger: string | null },
) => activeTrigger(text, text.length, state.dismissedTrigger, state.caretClosedTrigger);

it("keeps an Escape-dismissed mention closed as its query grows, as apps/web", () => {
  const dismissed = triggerKey(activeTrigger("see @", 5, null)!);
  const state = triggerStateAfterEdit("see @src", 8, dismissed);
  assert.isNull(open("see @src", state));
  // A new trigger elsewhere opens again.
  assert.isNotNull(open("see @src and @", triggerStateAfterEdit("see @src and @", 14, dismissed)));
});

it("never opens a menu on a caret move alone, but the next edit there does", () => {
  const text = "see @src then";
  const state = triggerStateAfterCaretMove(text, text.length, 8, {
    dismissedTrigger: null,
    caretClosedTrigger: null,
  });
  assert.isNull(activeTrigger(text, 8, state.dismissedTrigger, state.caretClosedTrigger));
  const edited = "see @srcs then";
  const after = triggerStateAfterEdit(edited, 9, state.dismissedTrigger);
  assert.isNotNull(activeTrigger(edited, 9, after.dismissedTrigger, after.caretClosedTrigger));
});

it("says why the # list is empty when the project has no readable pull requests, as apps/web", () => {
  const trigger = activeTrigger("see #", 5, null);
  assert.strictEqual(
    menuEmptyState(trigger, undefined, "unavailable"),
    "Pull requests are not available for this project.",
  );
  assert.strictEqual(
    menuEmptyState(trigger, undefined, "failed"),
    "Pull requests could not be read for this project.",
  );
});
