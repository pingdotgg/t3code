// @effect-diagnostics globalDate:off - Fixtures build ISO times relative to a fixed clock.
import {
  AuthKinChatScope,
  EnvironmentAuthorizationError,
  KinChatError,
  KinMemoryRulesChanged,
  KinOrgId,
  type KinMemoryRules,
  type KinMemorySaveRulesInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { KIN_CHECK_CONNECTION } from "./kinAnswers.ts";
import {
  KIN_RULES_COPY,
  KIN_RULES_MAX_BYTES,
  KIN_RULES_NO_EDITS,
  createKinRulesEditor,
  kinRulesProblem,
  kinRulesView,
} from "./kinRules.ts";

const orgId = KinOrgId.make("invented-org");
const NOW = new Date(2026, 10, 29, 15, 0);
const rules = (text: string, revision: string | null, by: string | null = "Mira Holt") =>
  ({
    text,
    revision,
    changedAt: revision === null ? null : new Date(2026, 10, 29, 9, 41).toISOString(),
    changedBy: revision === null ? null : by,
    lastSyncedAt: new Date(NOW.getTime() - 4 * 60_000).toISOString(),
  }) satisfies KinMemoryRules;
const OPENED = rules("Invented rule: quote in euros.\n", "a".repeat(40));
const THEIRS = rules("Invented rule: quote in kroner.\n", "b".repeat(40), "Oren Vale");

/** A host whose answer to each save the test gives. */
function harness(read: KinMemoryRules) {
  let edits = KIN_RULES_NO_EDITS;
  let refreshes = 0;
  const sent: Array<KinMemorySaveRulesInput> = [];
  const answers: Array<(input: KinMemorySaveRulesInput) => unknown> = [];
  const editor = createKinRulesEditor({
    orgId,
    device: "browser",
    save: async (input) => {
      sent.push(input);
      const answer = answers.shift()?.(input);
      return answer instanceof Error
        ? AsyncResult.failure(Cause.fail(answer))
        : AsyncResult.success(answer as KinMemoryRules);
    },
    update: (change) => {
      edits = change(edits);
    },
    refresh: () => {
      refreshes += 1;
    },
  });
  return {
    editor,
    sent,
    answer: (next: (input: KinMemorySaveRulesInput) => unknown) => answers.push(next),
    type: (text: string) => editor.type(kinRulesView(read, edits, NOW).held, text),
    save: (confirmed?: boolean) => editor.save(read, edits, confirmed),
    view: () => kinRulesView(read, edits, NOW),
    edits: () => edits,
    refreshes: () => refreshes,
  };
}

describe("kinRulesView", () => {
  it("says when the rules last changed and when Kin last checked the repository", () => {
    const view = kinRulesView(OPENED, KIN_RULES_NO_EDITS, NOW);
    expect(view.facts).toEqual([
      expect.stringMatching(/^Changed today .+ by Mira Holt$/),
      "Kin checked your memory repository 4 min ago",
    ]);
    expect(view.empty).toBe(false);
    expect(kinRulesView(rules("  \n", null), KIN_RULES_NO_EDITS, NOW)).toMatchObject({
      empty: true,
      facts: ["Kin checked your memory repository 4 min ago"],
    });
  });

  it("holds Save while the text is above the limit and says by how much", () => {
    const h = harness(OPENED);
    h.type("é".repeat(KIN_RULES_MAX_BYTES / 2 + 1536));
    expect(h.view()).toMatchObject({
      tooLarge: KIN_RULES_COPY.tooLarge("3 KiB"),
      canSave: false,
    });
    h.type("short");
    expect(h.view()).toMatchObject({ tooLarge: null, canSave: true });
  });
});

describe("createKinRulesEditor", () => {
  it("keeps the draft and its start through a read of newer rules", () => {
    const h = harness(OPENED);
    h.type("Invented rule: quote in dollars.\n");
    // The page's read moves on; the owner's text and the revision it began from stay.
    const later = rules("Invented rule: newer.\n", "c".repeat(40));
    expect(kinRulesView(later, h.edits(), NOW)).toMatchObject({
      text: "Invented rule: quote in dollars.\n",
      dirty: true,
      status: KIN_RULES_COPY.unsaved,
    });
    expect(h.edits().draft?.from.revision).toBe(OPENED.revision);
  });

  it("saves over the opened revision, then says the agents have them from their next turn", async () => {
    const h = harness(OPENED);
    h.type("Invented rule: quote in dollars.\n");
    const saved = rules("Invented rule: quote in dollars.\n", "d".repeat(40));
    h.answer(() => saved);
    await h.save();
    expect(h.sent).toEqual([
      { orgId, text: "Invented rule: quote in dollars.\n", revision: OPENED.revision },
    ]);
    expect(h.view()).toMatchObject({
      text: saved.text,
      dirty: false,
      held: saved,
      status: KIN_RULES_COPY.saved,
    });
    expect(h.refreshes()).toBe(1);
  });

  it("keeps the draft on a stale save, shows the current rules, and sends again only when asked", async () => {
    const h = harness(OPENED);
    h.type("Invented rule: mine.\n");
    h.answer(
      () => new KinMemoryRulesChanged({ message: "Standing rules changed.", current: THEIRS }),
    );
    await h.save();
    expect(h.sent).toHaveLength(1);
    const view = h.view();
    expect(view).toMatchObject({ text: "Invented rule: mine.\n", dirty: true, canSave: true });
    expect(view.changed).toEqual({
      text: THEIRS.text,
      who: expect.stringMatching(/^Oren Vale changed them today /),
    });
    // The owner's second Save is on purpose, over the rules it was shown.
    h.answer((input) => rules(input.text, "e".repeat(40)));
    await h.save();
    expect(h.sent[1]).toEqual({ orgId, text: "Invented rule: mine.\n", revision: THEIRS.revision });
    expect(h.view().changed).toBeNull();
  });

  it("takes the current rules in place of the draft when the owner chooses them", async () => {
    const h = harness(OPENED);
    h.type("Invented rule: mine.\n");
    h.answer(() => new KinMemoryRulesChanged({ message: "Changed.", current: THEIRS }));
    await h.save();
    h.editor.takeCurrent(OPENED);
    expect(h.view()).toMatchObject({ text: THEIRS.text, dirty: false, changed: null });
  });

  it.each([
    [
      "the connection",
      new Error("socket closed"),
      `${KIN_RULES_COPY.saveFailed} ${KIN_CHECK_CONNECTION}`,
    ],
    [
      "memory being away",
      new KinChatError({ reason: "unavailable", message: "Memory is unavailable." }),
      KIN_RULES_COPY.unavailable,
    ],
    [
      "a refusal",
      new KinChatError({ reason: "not_allowed", message: "Only the org owner may do that." }),
      KIN_RULES_COPY.refused,
    ],
    [
      "credentials in the text",
      new KinChatError({
        reason: "invalid_state",
        message: "Standing rules can’t contain credentials.",
      }),
      "Standing rules can’t contain credentials.",
    ],
  ])("keeps the draft when a save fails on %s", async (_, error, said) => {
    const h = harness(OPENED);
    h.type("Invented rule: mine.\n");
    h.answer(() => error);
    await h.save();
    expect(h.view()).toMatchObject({
      text: "Invented rule: mine.\n",
      dirty: true,
      canSave: true,
      problem: { text: said },
    });
  });

  it("asks before emptied rules withdraw every rule, and sends nothing until the owner says yes", async () => {
    const h = harness(OPENED);
    h.type("  \n");
    expect(h.view().withdraws).toBe(true);
    expect(await h.save()).toBe("ask");
    expect(h.sent).toEqual([]);
    h.answer(() => rules("", "f".repeat(40)));
    expect(await h.save(true)).toBe("sent");
    expect(h.sent).toEqual([{ orgId, text: "", revision: OPENED.revision }]);
    // With no rules to withdraw, the first ones are saved without a question.
    const first = harness(rules("", null));
    first.type("Invented rule: first.\n");
    expect(first.view().withdraws).toBe(false);
  });
});

describe("kinRulesProblem", () => {
  it.each([
    [new KinChatError({ reason: "disabled", message: "Kin is disabled." }), "disabled", false],
    [new KinChatError({ reason: "unavailable", message: "Down." }), "unavailable", true],
    [
      new EnvironmentAuthorizationError({
        message: "Missing scope.",
        requiredScope: AuthKinChatScope,
      }),
      "refused",
      false,
    ],
    [new Error("socket closed"), "offline", true],
    // The fix round's two refusals, by the placeholder tags kinRules.ts names until the join.
    [{ _tag: "KinMemoryRulesPairAgain", message: "Pair again." }, "pair_again", false],
    [{ _tag: "KinMemoryRulesTooLarge", size: 300 * 1024, bound: 256 * 1024 }, "too_large", false],
  ] as const)("names %s", (error, kind, retry) => {
    expect(kinRulesProblem(error, KIN_RULES_COPY.loadFailed, "phone")).toMatchObject({
      kind,
      retry,
    });
  });

  it("says how far over the limit rules from outside are, and names the device to pair again", () => {
    expect(
      kinRulesProblem(
        { _tag: "KinMemoryRulesTooLarge", size: 300 * 1024, bound: 256 * 1024 },
        KIN_RULES_COPY.loadFailed,
        "browser",
      ).text,
    ).toBe(KIN_RULES_COPY.tooLargeToShow("44 KiB"));
    expect(
      kinRulesProblem({ _tag: "KinMemoryRulesPairAgain" }, KIN_RULES_COPY.loadFailed, "phone").text,
    ).toBe(KIN_RULES_COPY.pairAgain("phone"));
  });
});
