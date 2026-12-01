import {
  initiativeCloseArgs,
  PluginCardError,
  type PluginInitiativeCloseInput,
  type PluginLiveInitiative,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canConfirm,
  closeCommandLines,
  closeInput,
  closeNotice,
  closeReducer,
  initialCloseState,
  initiativeReadyToClose,
  noteFieldLabel,
  quoteShellArg,
  type CloseDialogAction,
  type CloseDialogState,
  type CloseDialogTarget,
} from "./closeInitiative.logic";

const target = (overrides: Partial<CloseDialogTarget> = {}): CloseDialogTarget => ({
  environmentLabel: "work",
  slug: "checkout-retries",
  title: "Checkout retries",
  kind: "done",
  suggested: null,
  checkout: "/repo/checkout",
  pairOpen: false,
  interactive: true,
  ...overrides,
});

const run = (
  start: CloseDialogState,
  ...actions: ReadonlyArray<CloseDialogAction>
): CloseDialogState => actions.reduce(closeReducer, start);

const filled = (t: CloseDialogTarget, note = "tests green") =>
  run(initialCloseState(t), { type: "note", value: note });

const submitted = (t: CloseDialogTarget) => run(filled(t), { type: "submit" });

const consultMissing = (detail?: string) =>
  new PluginCardError({ reason: "consult-missing", ...(detail === undefined ? {} : { detail }) });

const baseInput: PluginInitiativeCloseInput = {
  slug: "checkout-retries",
  outcome: "verified",
  note: "tests green",
  dir: "/repo/checkout",
};

describe("quoteShellArg", () => {
  it("leaves a plain argument alone", () => {
    expect(quoteShellArg("checkout-retries")).toBe("checkout-retries");
    expect(quoteShellArg("--dir=/repo/checkout")).toBe("--dir=/repo/checkout");
  });

  it("wraps an argument with spaces in single quotes", () => {
    expect(quoteShellArg("--verified=tests green")).toBe("'--verified=tests green'");
  });

  it("closes, escapes and reopens the quote around an embedded single quote", () => {
    expect(quoteShellArg("--dropped=it's gone")).toBe(`'--dropped=it'\\''s gone'`);
  });

  it("keeps a leading dash and quotes only what needs it", () => {
    expect(quoteShellArg("--dropped=-rf")).toBe("--dropped=-rf");
    expect(quoteShellArg("--dropped=-rf now")).toBe("'--dropped=-rf now'");
  });

  it("quotes an empty argument and shell metacharacters", () => {
    expect(quoteShellArg("")).toBe("''");
    expect(quoteShellArg("--dropped=$HOME")).toBe("'--dropped=$HOME'");
    expect(quoteShellArg("--dropped=a;b")).toBe("'--dropped=a;b'");
    expect(quoteShellArg("--dropped=a\nb")).toBe("'--dropped=a\nb'");
  });
});

describe("closeCommandLines", () => {
  it("shows the pair close before the initiative close when the pair is open", () => {
    expect(closeCommandLines(baseInput, true)).toEqual([
      "dp pair close checkout-retries --abandon '--reason=tests green' --operator=rucode '--confirm=pair close --abandon checkout-retries' --json",
      "dp initiative close checkout-retries '--verified=tests green' --dir=/repo/checkout",
    ]);
  });

  it("leaves --reason off the pair close while the note is blank and adds it once typed", () => {
    const pairLine = (note: string) => closeCommandLines({ ...baseInput, note }, true)[0];
    const bare =
      "dp pair close checkout-retries --abandon --operator=rucode '--confirm=pair close --abandon checkout-retries' --json";
    expect(pairLine("")).toBe(bare);
    expect(pairLine("   ")).toBe(bare);
    expect(pairLine("tests green")).toContain("'--reason=tests green'");
  });

  it("shows only the initiative close when no pair is open", () => {
    expect(closeCommandLines(baseInput, false)).toEqual([
      "dp initiative close checkout-retries '--verified=tests green' --dir=/repo/checkout",
    ]);
  });

  it("omits --dir when there is no checkout", () => {
    expect(closeCommandLines({ ...baseInput, dir: null }, false)).toEqual([
      "dp initiative close checkout-retries '--verified=tests green'",
    ]);
  });

  it("quotes a note that begins with a dash or holds a single quote", () => {
    expect(
      closeCommandLines(
        { ...baseInput, outcome: "dropped", note: "-x it's moot", dir: null },
        false,
      ),
    ).toEqual([`dp initiative close checkout-retries '--dropped=-x it'\\''s moot'`]);
  });

  it("shows an evidence placeholder after --verified= while the note is blank and drops it once typed", () => {
    const line = (note: string) => closeCommandLines({ ...baseInput, note }, false)[0];
    expect(line("")).toBe(
      "dp initiative close checkout-retries --verified=<evidence> --dir=/repo/checkout",
    );
    expect(line("tests green")).toBe(
      "dp initiative close checkout-retries '--verified=tests green' --dir=/repo/checkout",
    );
  });

  it("shows a reason placeholder after --dropped= while the note is blank and drops it once typed", () => {
    const line = (note: string) =>
      closeCommandLines({ ...baseInput, outcome: "dropped", note }, false)[0];
    expect(line("")).toBe(
      "dp initiative close checkout-retries --dropped=<reason> --dir=/repo/checkout",
    );
    expect(line("moot")).toBe(
      "dp initiative close checkout-retries --dropped=moot --dir=/repo/checkout",
    );
  });

  it("treats a whitespace-only note in the dialog as blank", () => {
    const t = target({ kind: "dropped" });
    const state = run(initialCloseState(t), { type: "note", value: "   " });
    expect(closeCommandLines(closeInput(t, state), false)).toEqual([
      "dp initiative close checkout-retries --dropped=<reason> --dir=/repo/checkout",
    ]);
  });

  it("keeps the placeholder out of the real argv", () => {
    expect(initiativeCloseArgs({ ...baseInput, note: "" })).toEqual([
      "initiative",
      "close",
      "checkout-retries",
      "--verified=",
      "--dir=/repo/checkout",
    ]);
    expect(initiativeCloseArgs({ ...baseInput, outcome: "dropped", note: "" })).toContain(
      "--dropped=",
    );
  });

  it("appends the review-skip reason after --dir", () => {
    expect(
      closeCommandLines({ ...baseInput, consultSkipReason: "reviewed by hand" }, false),
    ).toEqual([
      "dp initiative close checkout-retries '--verified=tests green' --dir=/repo/checkout '--consult-skip=reviewed by hand'",
    ]);
  });
});

describe("closeInput", () => {
  it("follows the note and the selected outcome as the user edits", () => {
    const t = target();
    const start = initialCloseState(t);
    expect(closeCommandLines(closeInput(t, start), false)).toEqual([
      "dp initiative close checkout-retries --verified=<evidence> --dir=/repo/checkout",
    ]);
    const typed = run(start, { type: "note", value: "  all green  " });
    expect(closeCommandLines(closeInput(t, typed), false)).toEqual([
      "dp initiative close checkout-retries '--verified=all green' --dir=/repo/checkout",
    ]);
    const switched = run(typed, { type: "outcome", outcome: "unverified" });
    expect(closeCommandLines(closeInput(t, switched), false)).toEqual([
      "dp initiative close checkout-retries '--unverified=all green' --dir=/repo/checkout",
    ]);
  });

  it("echoes the displayed checkout so the server can detect drift", () => {
    expect(closeInput(target({ checkout: null }), filled(target())).dir).toBeNull();
    expect(closeInput(target({ checkout: "/other" }), filled(target())).dir).toBe("/other");
  });

  it("adds the review-skip reason only after a consult refusal and only once it is valid", () => {
    const t = target();
    const typedEarly = run(filled(t), { type: "skipReason", value: "reviewed by hand" });
    expect(closeInput(t, typedEarly).consultSkipReason).toBeUndefined();

    const refused = run(
      typedEarly,
      { type: "submit" },
      { type: "settled", result: { type: "error", error: consultMissing("no consult") } },
    );
    expect(closeInput(t, refused).consultSkipReason).toBe("reviewed by hand");

    const tooShort = run(refused, { type: "skipReason", value: "by hand" });
    expect(closeInput(t, tooShort).consultSkipReason).toBeUndefined();
  });
});

describe("initialCloseState", () => {
  it("fixes the outcome to dropped for a dropped card, whatever was suggested", () => {
    expect(initialCloseState(target({ kind: "dropped", suggested: "verified" })).outcome).toBe(
      "dropped",
    );
  });

  it("preselects the suggested outcome for a done card", () => {
    expect(initialCloseState(target({ suggested: "unverified" })).outcome).toBe("unverified");
    expect(initialCloseState(target({ suggested: "verified" })).outcome).toBe("verified");
  });

  it("falls back to verified when a done card has no usable suggestion", () => {
    expect(initialCloseState(target({ suggested: null })).outcome).toBe("verified");
    expect(initialCloseState(target({ suggested: "dropped" })).outcome).toBe("verified");
  });

  it("starts with an empty note and no skip field", () => {
    const state = initialCloseState(target());
    expect(state.note).toBe("");
    expect(state.skipRevealed).toBe(false);
    expect(state.phase).toEqual({ tag: "editing" });
  });
});

describe("noteFieldLabel", () => {
  it("asks for evidence when verified and a reason otherwise", () => {
    expect(noteFieldLabel("verified")).toBe("Evidence");
    expect(noteFieldLabel("unverified")).toBe("Reason");
    expect(noteFieldLabel("dropped")).toBe("Reason");
  });
});

describe("canConfirm", () => {
  it("is enabled for a filled note on an interactive target", () => {
    const t = target();
    expect(canConfirm(t, filled(t))).toBe(true);
  });

  it("is disabled while the note is empty or only whitespace", () => {
    const t = target();
    expect(canConfirm(t, initialCloseState(t))).toBe(false);
    expect(canConfirm(t, filled(t, "   \n "))).toBe(false);
  });

  it("is disabled while submitting", () => {
    const t = target();
    expect(canConfirm(t, submitted(t))).toBe(false);
  });

  it("is disabled when the card's environment is offline", () => {
    const t = target({ interactive: false });
    expect(canConfirm(t, filled(t))).toBe(false);
  });

  it("is disabled once the checkout changed, and after the close", () => {
    const t = target();
    const changed = run(submitted(t), {
      type: "settled",
      result: { type: "error", error: new PluginCardError({ reason: "close-target-changed" }) },
    });
    expect(canConfirm(t, changed)).toBe(false);
    const closed = run(submitted(t), {
      type: "settled",
      result: {
        type: "closed",
        result: {
          slug: "checkout-retries",
          outcome: "verified",
          closedAt: "2026-11-30T10:00:00.000Z",
          pair: "none",
        },
      },
    });
    expect(canConfirm(t, closed)).toBe(false);
  });

  describe("review-skip reason after a consult refusal", () => {
    const t = target();
    const refused = run(submitted(t), {
      type: "settled",
      result: { type: "error", error: consultMissing("no consult covers abc123") },
    });

    it("keeps confirm disabled with fewer than three words", () => {
      expect(canConfirm(t, refused)).toBe(false);
      expect(canConfirm(t, run(refused, { type: "skipReason", value: "reviewed" }))).toBe(false);
      expect(canConfirm(t, run(refused, { type: "skipReason", value: "  by   hand  " }))).toBe(
        false,
      );
    });

    it("enables confirm at exactly three words", () => {
      expect(canConfirm(t, run(refused, { type: "skipReason", value: "reviewed by hand" }))).toBe(
        true,
      );
    });

    it("stays disabled for a valid reason when the note is empty", () => {
      const emptyNote = run(
        refused,
        {
          type: "skipReason",
          value: "reviewed by hand",
        },
        { type: "note", value: "" },
      );
      expect(canConfirm(t, emptyNote)).toBe(false);
    });
  });
});

describe("closeReducer", () => {
  it("moves to submitting on submit and ignores a second submit", () => {
    const t = target();
    const once = submitted(t);
    expect(once.phase).toEqual({ tag: "submitting" });
    expect(closeReducer(once, { type: "submit" })).toBe(once);
  });

  it("ignores edits while submitting", () => {
    const t = target();
    const state = submitted(t);
    expect(closeReducer(state, { type: "note", value: "changed" })).toBe(state);
    expect(closeReducer(state, { type: "outcome", outcome: "dropped" })).toBe(state);
    expect(closeReducer(state, { type: "skipReason", value: "a b c" })).toBe(state);
  });

  it("ignores a result that arrives when nothing is in flight", () => {
    const state = filled(target());
    expect(closeReducer(state, { type: "settled", result: { type: "unknown" } })).toBe(state);
  });

  it("shows dp's consult message verbatim and reveals the skip field", () => {
    const t = target();
    const state = run(submitted(t), {
      type: "settled",
      result: { type: "error", error: consultMissing("no consult covers HEAD abc123") },
    });
    expect(state.phase).toEqual({
      tag: "refused-consult",
      message: "no consult covers HEAD abc123",
    });
    expect(state.skipRevealed).toBe(true);
    expect(closeNotice(state)).toEqual({ kind: "verbatim", text: "no consult covers HEAD abc123" });
  });

  it("falls back to the contract message when dp sent no detail", () => {
    const t = target();
    const state = run(submitted(t), {
      type: "settled",
      result: { type: "error", error: consultMissing() },
    });
    expect(closeNotice(state)).toEqual({
      kind: "verbatim",
      text: "Dispatch found no consult covering this checkout.",
    });
  });

  it("keeps the skip field and allows a retry after a different refusal", () => {
    const t = target();
    const state = run(
      submitted(t),
      { type: "settled", result: { type: "error", error: consultMissing("no consult") } },
      { type: "skipReason", value: "reviewed by hand" },
      { type: "submit" },
      {
        type: "settled",
        result: {
          type: "error",
          error: new PluginCardError({ reason: "close-refused", detail: "ledger is locked" }),
        },
      },
    );
    expect(state.skipRevealed).toBe(true);
    expect(closeNotice(state)).toEqual({ kind: "verbatim", text: "ledger is locked" });
    expect(canConfirm(t, state)).toBe(true);
  });

  it("shows dp's close refusal verbatim and allows a retry", () => {
    const t = target();
    const state = run(submitted(t), {
      type: "settled",
      result: {
        type: "error",
        error: new PluginCardError({ reason: "close-refused", detail: "ERROR: slug is locked" }),
      },
    });
    expect(state.phase).toEqual({ tag: "refused", message: "ERROR: slug is locked" });
    expect(state.skipRevealed).toBe(false);
    expect(canConfirm(t, state)).toBe(true);
    expect(run(state, { type: "submit" }).phase).toEqual({ tag: "submitting" });
  });

  it("uses the full error message for a refusal that is not dp's", () => {
    const t = target();
    const state = run(submitted(t), {
      type: "settled",
      result: {
        type: "error",
        error: new PluginCardError({ reason: "dp-missing" }),
      },
    });
    expect(closeNotice(state)).toEqual({
      kind: "verbatim",
      text: "The tool for recording answers is missing on this machine.",
    });
  });

  it("says the checkout changed and the command must be reviewed again", () => {
    const t = target();
    const state = run(submitted(t), {
      type: "settled",
      result: { type: "error", error: new PluginCardError({ reason: "close-target-changed" }) },
    });
    expect(state.phase).toEqual({ tag: "target-changed" });
    const notice = closeNotice(state);
    expect(notice?.kind).toBe("message");
    expect(notice?.kind === "message" ? notice.message : "").toContain("checkout changed");
    expect(closeReducer(state, { type: "note", value: "x" })).toBe(state);
    expect(closeReducer(state, { type: "submit" })).toBe(state);
  });

  it("says the card moves only when dispatch records the close when the outcome is unknown", () => {
    const t = target();
    const state = run(submitted(t), { type: "settled", result: { type: "unknown" } });
    expect(state.phase).toEqual({ tag: "unknown" });
    const notice = closeNotice(state);
    expect(notice?.kind).toBe("message");
    const text = notice?.kind === "message" ? notice.message : "";
    expect(text).toContain("could not confirm whether dispatch closed it");
    expect(text).toContain("moves only when dispatch records the close");
    expect(canConfirm(t, state)).toBe(true);
  });

  it("treats the server's close-outcome-unknown error as an unknown outcome, not a refusal", () => {
    const state = run(submitted(target()), {
      type: "settled",
      result: {
        type: "error",
        error: new PluginCardError({ reason: "close-outcome-unknown", detail: "dp did not exit." }),
      },
    });
    expect(state.phase).toEqual({ tag: "unknown" });
  });

  it("closes the dialog on success and has no notice", () => {
    const t = target();
    const state = run(submitted(t), {
      type: "settled",
      result: {
        type: "closed",
        result: {
          slug: "checkout-retries",
          outcome: "verified",
          closedAt: "2026-11-30T10:00:00.000Z",
          pair: "closed",
        },
      },
    });
    expect(state.phase).toEqual({ tag: "closed" });
    expect(closeNotice(state)).toBeNull();
  });

  it("has no notice while editing or submitting", () => {
    const t = target();
    expect(closeNotice(initialCloseState(t))).toBeNull();
    expect(closeNotice(submitted(t))).toBeNull();
  });
});

describe("initiativeReadyToClose", () => {
  const part = (id: string, status: string) => ({
    id,
    title: id,
    wave: 0,
    status,
    threadIds: [],
  });
  const initiative = (overrides: Partial<PluginLiveInitiative> = {}): PluginLiveInitiative => ({
    slug: "checkout-retries",
    title: "Checkout retries",
    closed: false,
    wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 0 },
    settled: { count: 0, total: 0 },
    running: 0,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: "2026-11-30T10:00:00.000Z",
    parts: [],
    ...overrides,
  });

  it("is false without an initiative", () => {
    expect(initiativeReadyToClose(null)).toBe(false);
  });

  it("is false when the initiative has no parts", () => {
    expect(initiativeReadyToClose(initiative({ parts: [] }))).toBe(false);
  });

  it("is false when one part is not merged", () => {
    expect(
      initiativeReadyToClose(
        initiative({ parts: [part("a", "merged"), part("b", "mr-open"), part("c", "merged")] }),
      ),
    ).toBe(false);
  });

  it("is true when every part is merged", () => {
    expect(
      initiativeReadyToClose(initiative({ parts: [part("a", "merged"), part("b", "merged")] })),
    ).toBe(true);
    expect(initiativeReadyToClose(initiative({ parts: [part("a", "merged")] }))).toBe(true);
  });

  it("is false when the initiative is already closed", () => {
    expect(initiativeReadyToClose(initiative({ closed: true, parts: [part("a", "merged")] }))).toBe(
      false,
    );
  });
});
