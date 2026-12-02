// @effect-diagnostics globalDate:off - Fixtures build ISO times relative to a fixed clock.
import {
  AuthKinChatScope,
  EnvironmentAuthorizationError,
  KinChatError,
  KinMemoryRulesChanged,
  KinMemoryRulesPairAgain,
  KinMemoryRulesTooLarge,
  KinOrgId,
  type KinMemoryRules,
  type KinMemorySaveRulesInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { KIN_CHECK_CONNECTION } from "./kinAnswers.ts";
import {
  KIN_RULES_COPY,
  KIN_RULES_EXAMPLES,
  KIN_RULES_MAX_BYTES,
  KIN_RULES_NO_EDITS,
  KIN_RULES_SEARCH_FROM,
  createKinRulesEditor,
  kinRuleAdd,
  kinRuleRemove,
  kinRuleRows,
  kinRuleSearch,
  kinRuleSet,
  kinRulesProblem,
  kinRulesView,
  type KinRulesRead,
} from "./kinRules.ts";

const orgId = KinOrgId.make("invented-org");
const isChatError = Schema.is(KinChatError);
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
const tooLarge = (revision: string, sizeBytes = 300 * 1024) =>
  new KinMemoryRulesTooLarge({
    message: "The saved standing rules are too large.",
    revision,
    sizeBytes,
    maxBytes: 256 * 1024,
  });

/** A host whose answer to each save the test gives. */
function harness(read: KinRulesRead) {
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
    type: (text: string) => editor.type(kinRulesView(read, edits, { now: NOW }).held, text),
    save: (confirmed?: boolean) => editor.save(read, edits, confirmed),
    view: () => kinRulesView(read, edits, { now: NOW }),
    edits: () => edits,
    refreshes: () => refreshes,
  };
}

describe("kinRulesView", () => {
  it("says when the rules last changed, and nothing about an empty rulebook", () => {
    const view = kinRulesView(OPENED, KIN_RULES_NO_EDITS, { now: NOW });
    expect(view.facts).toEqual([expect.stringMatching(/^Changed today .+ by Mira Holt$/)]);
    expect(view.empty).toBe(false);
    // The host signs the owner's own change with their display name; a name it can't match stays.
    expect(
      kinRulesView(OPENED, KIN_RULES_NO_EDITS, { now: NOW, me: "mira holt" }).facts[0],
    ).toMatch(/^Changed today .+ by you$/);
    expect(
      kinRulesView(OPENED, KIN_RULES_NO_EDITS, { now: NOW, me: "Oren Vale" }).facts[0],
    ).toMatch(/by Mira Holt$/);
    expect(kinRulesView(rules("  \n", null), KIN_RULES_NO_EDITS, { now: NOW })).toMatchObject({
      empty: true,
      facts: [],
    });
    // A rulebook of headings alone is empty too: the editor opens blank, on its examples.
    expect(
      kinRulesView(rules("# Rules\n\n", null), KIN_RULES_NO_EDITS, { now: NOW }),
    ).toMatchObject({ empty: true, text: "", facts: [] });
  });

  it("holds Save while the text is above the limit and says by how much", () => {
    const h = harness(OPENED);
    h.type("é".repeat(KIN_RULES_MAX_BYTES / 2 + 1536));
    expect(h.view()).toMatchObject({
      tooLarge: KIN_RULES_COPY.tooLarge("3 KiB", "256 KiB"),
      canSave: false,
    });
    h.type("short");
    expect(h.view()).toMatchObject({ tooLarge: null, canSave: true });
  });
});

describe("the rules as a list", () => {
  const BOOK = "# Rules\n\n- Invented rule one.\n- Invented rule two.\n\nInvented rule three.\n";

  it("shows one rule per line, leaving headings, blank lines and list marks in the text", () => {
    expect(kinRuleRows(BOOK, BOOK)).toEqual([
      { line: 2, text: "Invented rule one.", fresh: false },
      { line: 3, text: "Invented rule two.", fresh: false },
      { line: 5, text: "Invented rule three.", fresh: false },
    ]);
  });

  it("changes, removes and adds rules in the text, keeping every line it doesn't touch", () => {
    expect(kinRuleSet(BOOK, 3, "  Invented rule\ntwo, changed. ")).toBe(
      "# Rules\n\n- Invented rule one.\n- Invented rule two, changed.\n\nInvented rule three.\n",
    );
    // An emptied rule goes, as Remove does.
    expect(kinRuleSet(BOOK, 2, " ")).toBe(kinRuleRemove(BOOK, 2));
    expect(kinRuleRemove(BOOK, 2)).toBe(
      "# Rules\n\n- Invented rule two.\n\nInvented rule three.\n",
    );
    // A new rule goes last, marked as the last rule is; an empty one adds nothing.
    expect(kinRuleAdd("- Invented rule one.\n\n", "Invented rule four.")).toBe(
      "- Invented rule one.\n- Invented rule four.\n",
    );
    expect(kinRuleAdd("", "Invented rule four.")).toBe("Invented rule four.\n");
    expect(kinRuleAdd(BOOK, "  ")).toBe(BOOK);
  });

  it("marks a rule added since the last save, so it can be taken out again", () => {
    const view = kinRulesView(rules(BOOK, "a".repeat(40)), {
      ...KIN_RULES_NO_EDITS,
      draft: { text: kinRuleAdd(BOOK, "Invented rule four."), from: rules(BOOK, "a".repeat(40)) },
    });
    expect(view.rows.map((row) => row.fresh)).toEqual([false, false, false, true]);
    expect(view.dirty).toBe(true);
  });

  it("offers examples only while nothing is saved, leaving out the ones added", () => {
    const empty = rules("", null);
    expect(kinRulesView(empty, KIN_RULES_NO_EDITS).examples).toEqual(KIN_RULES_EXAMPLES);
    const first = KIN_RULES_EXAMPLES[0]!;
    const added = kinRulesView(empty, {
      ...KIN_RULES_NO_EDITS,
      draft: { text: kinRuleAdd("", first), from: empty },
    });
    expect(added.examples).toEqual(KIN_RULES_EXAMPLES.slice(1));
    expect(added.rows).toEqual([{ line: 0, text: first, fresh: true }]);
    expect(kinRulesView(OPENED, KIN_RULES_NO_EDITS).examples).toEqual([]);
  });

  it("is searchable past twenty rules, matching every typed word", () => {
    const many = Array.from(
      { length: KIN_RULES_SEARCH_FROM + 1 },
      (_, n) => `Invented rule ${n}.`,
    ).join("\n");
    expect(kinRulesView(rules(many, "a".repeat(40)), KIN_RULES_NO_EDITS).searchable).toBe(true);
    expect(kinRulesView(OPENED, KIN_RULES_NO_EDITS).searchable).toBe(false);
    const rows = kinRuleRows(BOOK, BOOK);
    expect(kinRuleSearch(rows, "RULE two").map((row) => row.line)).toEqual([3]);
    expect(kinRuleSearch(rows, "  ")).toBe(rows);
  });
});

describe("createKinRulesEditor", () => {
  it("keeps the draft and its start through a read of newer rules", () => {
    const h = harness(OPENED);
    h.type("Invented rule: quote in dollars.\n");
    // The page's read moves on; the owner's text and the revision it began from stay.
    const later = rules("Invented rule: newer.\n", "c".repeat(40));
    expect(kinRulesView(later, h.edits(), { now: NOW })).toMatchObject({
      text: "Invented rule: quote in dollars.\n",
      dirty: true,
      status: KIN_RULES_COPY.unsaved,
    });
    expect(h.edits().draft?.from.revision).toBe(OPENED.revision);
  });

  it("saves over the opened revision, then says the agents have them from their next reply", async () => {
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
    // The owner's next Save asks first: it replaces rules someone else just wrote.
    expect(view.ask).toEqual({
      title: KIN_RULES_COPY.stale.replace.title,
      detail: KIN_RULES_COPY.stale.replace.detail(view.changed?.who ?? ""),
      action: KIN_RULES_COPY.stale.replace.action,
    });
    expect(await h.save()).toBe("ask");
    // Cancelling is not answering: the draft and the current rules both stay, and nothing went.
    expect(h.sent).toHaveLength(1);
    expect(h.view()).toMatchObject({
      text: "Invented rule: mine.\n",
      changed: { text: THEIRS.text },
    });
    h.answer((input) => rules(input.text, "e".repeat(40)));
    expect(await h.save(true)).toBe("sent");
    expect(h.sent[1]).toEqual({ orgId, text: "Invented rule: mine.\n", revision: THEIRS.revision });
    expect(h.view()).toMatchObject({ changed: null, ask: null });
  });

  it("lets the owner put the opened text back over rules that changed meanwhile", async () => {
    const h = harness(OPENED);
    h.type("Invented rule: mine.\n");
    h.answer(() => new KinMemoryRulesChanged({ message: "Changed.", current: THEIRS }));
    await h.save();
    h.type(OPENED.text);
    expect(h.view()).toMatchObject({ dirty: true, canSave: true });
    // Typed to match the current rules, there is nothing to save over them.
    h.type(THEIRS.text);
    expect(h.view()).toMatchObject({ dirty: false, canSave: false });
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
      "a host with no way to publish memory",
      new KinChatError({
        reason: "invalid_state",
        message:
          "Standing rules can’t be saved on this host because memory has no way to publish; ask the host administrator to set up memory publishing.",
      }),
      "Standing rules can’t be saved on this host because memory has no way to publish; ask the host administrator to set up memory publishing.",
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
    // Only a request that got no answer, or memory being away, is worth another go.
    expect(h.view().problem?.retry).toBe(
      isChatError(error) ? error.reason === "unavailable" : true,
    );
    expect(h.sent).toHaveLength(1);
  });

  it("asks before emptied rules withdraw every rule, and sends nothing until the owner says yes", async () => {
    const h = harness(OPENED);
    h.type("  \n");
    expect(h.view().ask).toEqual(KIN_RULES_COPY.withdraw);
    expect(await h.save()).toBe("ask");
    expect(h.sent).toEqual([]);
    h.answer(() => rules("", "f".repeat(40)));
    expect(await h.save(true)).toBe("sent");
    expect(h.sent).toEqual([{ orgId, text: "", revision: OPENED.revision }]);
    expect(h.view().status).toBe(KIN_RULES_COPY.savedEmpty);
  });

  it("saves the first rules over the revision a missing file reads at, without a question", async () => {
    const missing = rules("", "9".repeat(40));
    const first = harness(missing);
    expect(first.view().empty).toBe(true);
    first.type("Invented rule: first.\n");
    expect(first.view().ask).toBeNull();
    first.answer((input) => rules(input.text, "8".repeat(40)));
    expect(await first.save()).toBe("sent");
    expect(first.sent).toEqual([
      { orgId, text: "Invented rule: first.\n", revision: missing.revision },
    ]);
  });

  it("replaces rules too large to show only once the owner says yes, over the revision the host named", async () => {
    const refusal = tooLarge("d".repeat(40));
    const h = harness(refusal);
    expect(h.view()).toMatchObject({
      text: "",
      empty: false,
      canSave: false,
      facts: [],
      editorLabel: KIN_RULES_COPY.replace.editor,
      saveLabel: KIN_RULES_COPY.replace.action,
      replacing: {
        title: KIN_RULES_COPY.replace.title,
        detail: KIN_RULES_COPY.replace.detail("44 KiB", "256 KiB"),
      },
    });
    h.type("Invented rule: short.\n");
    expect(h.view().ask?.title).toBe(KIN_RULES_COPY.replace.confirmTitle);
    expect(await h.save()).toBe("ask");
    expect(h.sent).toEqual([]);
    h.answer((input) => rules(input.text, "e".repeat(40)));
    expect(await h.save(true)).toBe("sent");
    expect(h.sent).toEqual([
      { orgId, text: "Invented rule: short.\n", revision: refusal.revision },
    ]);
    expect(h.view()).toMatchObject({ replacing: null, status: KIN_RULES_COPY.saved });
  });

  it("shows a repeated too-large refusal and sends again only on the owner's next yes", async () => {
    const h = harness(OPENED);
    h.type("Invented rule: mine.\n");
    h.answer(() => tooLarge("d".repeat(40)));
    await h.save();
    // The rules grew past the limit outside: the draft becomes their replacement, unsent.
    expect(h.sent).toHaveLength(1);
    expect(h.view()).toMatchObject({
      text: "Invented rule: mine.\n",
      canSave: true,
      problem: null,
    });
    expect(h.view().replacing?.detail).toBe(KIN_RULES_COPY.replace.detail("44 KiB", "256 KiB"));
    h.answer(() => tooLarge("f".repeat(40), 512 * 1024));
    expect(await h.save()).toBe("ask");
    await h.save(true);
    expect(h.sent.map((save) => save.revision)).toEqual([OPENED.revision, "d".repeat(40)]);
    expect(h.view().replacing?.detail).toBe(KIN_RULES_COPY.replace.detail("256 KiB", "256 KiB"));
    expect(h.sent).toHaveLength(2);
    await h.save(true);
    expect(h.sent[2]?.revision).toBe("f".repeat(40));
  });
});

describe("kinRulesProblem", () => {
  it.each([
    [
      new KinChatError({ reason: "disabled", message: "Avalon Flow is disabled." }),
      "disabled",
      false,
    ],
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
    [new KinMemoryRulesPairAgain({ message: "Pair it again." }), "pair_again", false],
    [tooLarge("d".repeat(40)), "too_large", false],
    // The reusable development token is refused plainly, never asked to pair again.
    [new KinChatError({ reason: "not_allowed", message: "Not allowed." }), "refused", false],
  ] as const)("names %s", (error, kind, retry) => {
    expect(kinRulesProblem(error, KIN_RULES_COPY.loadFailed, "phone")).toMatchObject({
      kind,
      retry,
    });
  });

  it("says the host's own sentence for a device to pair again", () => {
    const said =
      "This device was signed in before Avalon Flow recorded how devices were paired; pair it again to see or change standing rules.";
    expect(
      kinRulesProblem(
        new KinMemoryRulesPairAgain({ message: said }),
        KIN_RULES_COPY.loadFailed,
        "phone",
      ).text,
    ).toBe(said);
  });
});
