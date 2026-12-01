import { describe, expect, it } from "@effect/vitest";

import { readLedgerActivity } from "./ledgerActivity.ts";

const line = (row: Record<string, unknown>) => `${JSON.stringify(row)}\n`;

const created = (title: string, at = "2026-11-01T09:00:00Z") =>
  line({ type: "initiative-created", at, slug: "alpha", title });

describe("ledger activity", () => {
  it("reports an empty ledger as untitled, unclosed and without activity", () => {
    expect(readLedgerActivity("")).toEqual({ title: null, lastEventAt: null, closure: null });
  });

  it("takes the title from the initiative-created event and the latest at over every event", () => {
    const activity = readLedgerActivity(
      created("Board triage") +
        line({ type: "gate-pass", at: "2026-11-03T10:00:00Z", part: "core" }) +
        line({ type: "wave-open", at: "2026-11-02T10:00:00Z" }),
    );
    expect(activity).toEqual({
      title: "Board triage",
      lastEventAt: "2026-11-03T10:00:00.000Z",
      closure: null,
    });
  });

  it("reports the latest at in UTC whatever offset the ledger wrote it with", () => {
    const activity = readLedgerActivity(
      line({ type: "nod", at: "2026-11-03T12:00:00+02:00" }) +
        line({ type: "nod", at: "2026-11-03T09:30:00Z" }),
    );
    expect(activity.lastEventAt).toBe("2026-11-03T10:00:00.000Z");
  });

  it("lets rows without a usable at contribute nothing to the times", () => {
    const activity = readLedgerActivity(
      line({ type: "initiative-created", slug: "alpha", title: "Untimed" }) +
        line({ type: "nod", at: "not a time" }) +
        line({ type: "nod", at: 1_800_000_000 }),
    );
    expect(activity).toEqual({ title: "Untimed", lastEventAt: null, closure: null });
  });

  it("skips malformed lines and still reads the rest of the ledger", () => {
    const activity = readLedgerActivity(
      created("Survives") +
        '{"type":"nod","at":"2026-11-09T00:00:00Z"\n' +
        "42\n" +
        "null\n" +
        '["initiative-closed"]\n' +
        "\n" +
        line({ type: "nod", at: "2026-11-04T00:00:00Z" }),
    );
    expect(activity).toEqual({
      title: "Survives",
      lastEventAt: "2026-11-04T00:00:00.000Z",
      closure: null,
    });
  });

  it("reads a final line that has no trailing newline", () => {
    const activity = readLedgerActivity(
      created("No newline") +
        JSON.stringify({
          type: "initiative-closed",
          at: "2026-11-05T00:00:00Z",
          outcome: "dropped",
          reason: "moot",
        }),
    );
    expect(activity.closure).toEqual({
      outcome: "dropped",
      at: "2026-11-05T00:00:00.000Z",
      note: "moot",
    });
  });

  it.each([
    {
      name: "completed with verified evidence as verified, with that evidence as the note",
      row: { outcome: "completed", verified: "gate passed on main at abc123" },
      closure: { outcome: "verified", note: "gate passed on main at abc123" },
    },
    {
      name: "completed with verified and notVerified as verified",
      row: { outcome: "completed", verified: "smoke test passed", notVerified: "- mobile" },
      closure: { outcome: "verified", note: "smoke test passed" },
    },
    {
      name: "completed with unverified evidence as unverified, with that evidence as the note",
      row: { outcome: "completed", unverified: "released, not yet used live" },
      closure: { outcome: "unverified", note: "released, not yet used live" },
    },
    {
      name: "completed without evidence as unverified with no note",
      row: { outcome: "completed" },
      closure: { outcome: "unverified", note: null },
    },
    {
      name: "dropped as dropped, with the reason as the note",
      row: { outcome: "dropped", reason: "superseded by the board rework" },
      closure: { outcome: "dropped", note: "superseded by the board rework" },
    },
    {
      name: "dropped without a reason as dropped with no note",
      row: { outcome: "dropped" },
      closure: { outcome: "dropped", note: null },
    },
  ])("maps $name", ({ row, closure }) => {
    const activity = readLedgerActivity(
      created("Closing") + line({ type: "initiative-closed", at: "2026-11-06T08:00:00Z", ...row }),
    );
    expect(activity.closure).toEqual({ ...closure, at: "2026-11-06T08:00:00.000Z" });
    expect(activity.lastEventAt).toBe("2026-11-06T08:00:00.000Z");
  });

  it("reports a closure without an at with a null time", () => {
    const activity = readLedgerActivity(
      created("Old close") + line({ type: "initiative-closed", outcome: "completed" }),
    );
    expect(activity.closure).toEqual({ outcome: "unverified", at: null, note: null });
    expect(activity.lastEventAt).toBe("2026-11-01T09:00:00.000Z");
  });

  it("reports the later of two closures, even when its at is earlier", () => {
    const activity = readLedgerActivity(
      created("Closed twice") +
        line({
          type: "initiative-closed",
          at: "2026-11-17T07:43:09Z",
          outcome: "dropped",
          reason: "first",
        }) +
        line({
          type: "initiative-closed",
          at: "2026-11-17T07:43:06Z",
          outcome: "completed",
          verified: "second",
        }),
    );
    expect(activity.closure).toEqual({
      outcome: "verified",
      at: "2026-11-17T07:43:06.000Z",
      note: "second",
    });
    expect(activity.lastEventAt).toBe("2026-11-17T07:43:09.000Z");
  });

  it("ignores a closure with an unknown outcome rather than guessing one", () => {
    const activity = readLedgerActivity(
      created("Unknown") +
        line({ type: "initiative-closed", at: "2026-11-06T08:00:00Z", outcome: "paused" }),
    );
    expect(activity.closure).toBeNull();
  });

  it("clears the closure when the initiative is reopened", () => {
    const activity = readLedgerActivity(
      created("Reopened") +
        line({
          type: "initiative-closed",
          at: "2026-11-05T08:00:00Z",
          outcome: "completed",
          verified: "shipped",
        }) +
        line({ type: "initiative-reopened", at: "2026-11-06T08:00:00Z", reason: "more to do" }),
    );
    expect(activity.closure).toBeNull();
    expect(activity.lastEventAt).toBe("2026-11-06T08:00:00.000Z");
  });

  it("reports the closure that follows a reopen", () => {
    const activity = readLedgerActivity(
      created("Closed again") +
        line({
          type: "initiative-closed",
          at: "2026-11-05T08:00:00Z",
          outcome: "dropped",
          reason: "first",
        }) +
        line({ type: "initiative-reopened", at: "2026-11-06T08:00:00Z" }) +
        line({
          type: "initiative-closed",
          at: "2026-11-07T08:00:00Z",
          outcome: "completed",
          verified: "second",
        }),
    );
    expect(activity.closure).toEqual({
      outcome: "verified",
      at: "2026-11-07T08:00:00.000Z",
      note: "second",
    });
  });
});
