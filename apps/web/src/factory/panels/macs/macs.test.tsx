// oxlint-disable effecttsgo/node-builtin-import -- the test writes a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { collectOtherMacs, fitOtherMacs } from "../../../../../../factory/workflows/lib/macs-wire";
import type { Run } from "../../../../../../factory/workflows/lib/factory-status";
import { decodeFactoryStatus, type FactoryStatus } from "../../types";
import fixture from "../../fixtures/factory-status.synthetic.json";
import { MacsPanel } from "../MacsPanel";

const NOW = 1_765_814_100_000;
const MAX = 64 * 1024;
const HOME = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "macs-"));
NodeFS.mkdirSync(NodePath.join(HOME, ".infinitearch", "factory"), { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(HOME, ".infinitearch", "factory", "mac.json"),
  JSON.stringify({ label: "me", macs: ["me", "studio", "BAD NAME", "pro"] }),
);
const base = (extra: Record<string, unknown> = {}): FactoryStatus => {
  const decoded = decodeFactoryStatus(JSON.stringify({ ...fixture, ...extra }));
  if (decoded._tag !== "Success" && !("success" in decoded)) throw new Error("fixture");
  return (decoded as unknown as { success: FactoryStatus }).success;
};
const html = (status: FactoryStatus, now = NOW) =>
  renderToStaticMarkup(<MacsPanel status={status} now={now} />);

describe("checklist 37: the other Macs, read only, with snapshot age", () => {
  it("shows both other Macs with their snapshot age and a stale state", () => {
    const out = html(base());
    expect(out).toContain("synthetic-studio");
    expect(out).toContain("synthetic-air");
    expect(out).toContain("<time");
    expect(out.match(/Stale:/g)).toHaveLength(1);
    expect(out).toContain("Live: this Mac");
  });

  it("says Not collected yet when nothing was read, and shows the failure when GitHub failed", () => {
    const empty = base({ otherMacs: undefined, otherMacsSource: undefined });
    expect(html(empty)).toContain("Not collected yet");
    const failed = base({
      otherMacs: [],
      otherMacsSource: { ok: false, at: NOW, errorCategory: "needs-sign-in" },
    });
    expect(html(failed)).toContain("needs a sign-in");
    expect(html(failed)).toContain("Failed:");
  });

  it("reads GitHub at most every five minutes and never throws", async () => {
    const calls: Array<string> = [];
    const args = { home: HOME, fallbackSelf: "me", baseBytes: 0 };
    const run: Run = async (_program, args) => {
      calls.push(args.join(" "));
      return { ok: false, errorCategory: "failed" } as never;
    };
    const previous = {
      schemaVersion: 1,
      otherMacs: [],
      otherMacsSource: { ok: true, at: NOW - 60_000, errorCategory: null },
    };
    const kept = await collectOtherMacs({ ...args, run, now: NOW, previous });
    expect(calls).toHaveLength(0);
    expect(kept.otherMacsSource?.at).toBe(NOW - 60_000);
    const later = await collectOtherMacs({ ...args, run, now: NOW + 600_000, previous });
    expect(calls.length).toBeGreaterThan(0);
    expect(later.otherMacsSource?.ok).toBe(false);
    const throwing: Run = () => {
      throw new Error("boom");
    };
    const after = await collectOtherMacs({ ...args, run: throwing, now: NOW, previous: {} });
    expect(after.otherMacsSource?.ok).toBe(false);
  });
});

describe("checklist 38: parity per Mac with differences flagged", () => {
  it("shows the four facts and flags what differs", () => {
    const out = html(base());
    for (const word of ["Kit commit", "Install", "Crews signed in", "Orca version"]) {
      expect(out).toContain(word);
    }
    expect(out).toContain("Differs from");
    expect(out).toContain("0000000");
    expect(out).toContain("1111111");
  });

  it("flags nothing when the Macs agree", () => {
    const [a] = base().otherMacs ?? [];
    const out = html(base({ otherMacs: [a, { ...a, label: "synthetic-pro" }] }));
    expect(out).not.toContain("Differs from");
  });
});

describe("checklist 39: never a control for another Mac", () => {
  it("renders no button, link or form", () => {
    const out = html(base());
    expect(out).not.toMatch(/<(button|a|form|input|select)\b/);
  });
});

describe("the other Macs never push the document past its limit", () => {
  const hostile = (label: string) => ({
    label,
    snapshotAt: NOW,
    ageMs: 0,
    kitCommit: "k".repeat(40),
    installDone: true,
    crewsSignedIn: Array.from({ length: 8 }, () => "c".repeat(40)),
    orcaVersion: "v".repeat(40),
  });
  it("cuts a 15 KB set to its own share and counts what went", () => {
    const set = Array.from({ length: 30 }, (_, i) => hostile(`mac-${i}`));
    expect(Buffer.byteLength(JSON.stringify(set))).toBeGreaterThan(15_000);
    const { kept, omitted } = fitOtherMacs(set, 40_000);
    expect(kept.length + omitted).toBe(set.length);
    expect(40_000 + Buffer.byteLength(JSON.stringify(kept))).toBeLessThan(MAX);
    expect(fitOtherMacs(set, MAX).kept).toHaveLength(0);
  });

  it("reads only the Macs this Mac lists and counts the other files", async () => {
    const reads: Array<string> = [];
    const run: Run = async (_program, args) => {
      const target = args.join(" ");
      reads.push(target);
      if (target.includes("contents?ref=")) {
        const entry = (name: string) => ({ name, sha: "a".repeat(40) });
        return {
          ok: true,
          stdout: JSON.stringify(["studio.json", "zzz.json", "yyy.json", "me.json"].map(entry)),
        } as never;
      }
      return { ok: false, errorCategory: "failed" } as never;
    };
    const out = await collectOtherMacs({
      home: HOME,
      fallbackSelf: "me",
      run,
      now: NOW,
      previous: {},
      baseBytes: 0,
    });
    expect(reads.some((read) => read.includes("zzz.json") || read.includes("me.json"))).toBe(false);
    expect(out.otherMacsUnlisted).toBe(2);
  });

  it("backs off longer after each failure, up to thirty minutes", async () => {
    const run: Run = async () => ({ ok: false, errorCategory: "failed" }) as never;
    const args = { home: HOME, fallbackSelf: "me", baseBytes: 0, run };
    const first = await collectOtherMacs({ ...args, now: NOW, previous: {} });
    expect(first.otherMacsFailures).toBe(1);
    const doc = { schemaVersion: 1, ...first };
    const held = await collectOtherMacs({ ...args, now: NOW + 9 * 60_000, previous: doc });
    expect(held.otherMacsFailures).toBe(1);
    const second = await collectOtherMacs({ ...args, now: NOW + 10 * 60_000, previous: doc });
    expect(second.otherMacsFailures).toBe(2);
  });

  it("cleans an old document's Macs again", async () => {
    const run: Run = async () => ({ ok: false, errorCategory: "failed" }) as never;
    const previous = {
      schemaVersion: 1,
      otherMacs: [
        { ...hostile("studio"), kitCommit: "ab\u001b[31mcd\u0007" },
        { label: "BAD NAME" },
      ],
      otherMacsSource: { ok: true, at: NOW - 1000, errorCategory: null },
    };
    const out = await collectOtherMacs({
      home: HOME,
      fallbackSelf: "me",
      run,
      now: NOW,
      previous,
      baseBytes: 0,
    });
    expect(out.otherMacs.map((mac) => mac.label)).toEqual(["studio"]);
    expect(out.otherMacs[0]?.kitCommit).toBe("abcd");
  });
});

describe("a Mac that did not report is never shown as no, and never flagged", () => {
  it("shows Not collected yet once for unreported facts and no false Differs", () => {
    const partial = {
      label: "synthetic-pro",
      snapshotAt: NOW,
      ageMs: 0,
      kitCommit: null,
      installDone: null,
      crewsSignedIn: null,
      orcaVersion: null,
    };
    const out = html(
      base({ otherMacs: [partial], otherMacsSource: { ok: true, at: NOW, errorCategory: null } }),
    );
    expect(out).not.toContain("Not done");
    expect(out).not.toContain("None");
    expect(out).not.toContain("Differs from");
    const section = out.slice(out.indexOf("synthetic-pro"));
    expect(section.match(/Not collected yet/g)).toHaveLength(1);
  });

  it("uses the age measured at read time", () => {
    const [studio] = base().otherMacs ?? [];
    const old = { ...studio, snapshotAt: NOW, ageMs: 20 * 60_000 };
    const out = html(
      base({ otherMacs: [old], otherMacsSource: { ok: true, at: NOW, errorCategory: null } }),
    );
    expect(out).toContain("Stale:");
  });
});
