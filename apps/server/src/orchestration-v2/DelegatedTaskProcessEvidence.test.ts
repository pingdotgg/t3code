import { assert, describe, it } from "@effect/vitest";

import { deriveDelegatedTaskActivity } from "./DelegatedTaskActivity.ts";
import {
  advanceProcessSample,
  markedTree,
  parseProcEnvironment,
  parsePsEnvironment,
  parseCpuTimeMs,
  parseProcessTable,
  parseWindowsProcessTable,
  processTree,
} from "./DelegatedTaskProcessEvidence.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-12-10T12:00:00.000Z");

const table = (cpu: { readonly shell: string; readonly build: string }) =>
  parseProcessTable(
    [
      "    1     0   0:00.10 /sbin/init",
      "  100     1   0:05.00 /usr/bin/provider --acp",
      "  101   100   0:01.00 node /opt/mcp/server.js",
      `  102   100   ${cpu.shell} /bin/zsh -c cargo build --release`,
      `  103   102   ${cpu.build} cargo build --release`,
      "  900     1  10:00.00 /usr/bin/unrelated",
      "not a row",
    ].join("\n"),
  );

describe("parseCpuTimeMs", () => {
  it("reads macOS and Linux cumulative CPU time formats", () => {
    assert.strictEqual(parseCpuTimeMs("0:05.50"), 5_500);
    assert.strictEqual(parseCpuTimeMs("1:02:03.00"), 3_723_000);
    assert.strictEqual(parseCpuTimeMs("00:01:30"), 90_000);
    assert.strictEqual(parseCpuTimeMs("2-01:00:00"), 176_400_000);
    assert.strictEqual(parseCpuTimeMs("garbage"), undefined);
  });
});

describe("parseWindowsProcessTable", () => {
  it("reads pid, parent, CPU milliseconds and the command line", () => {
    const rows = parseWindowsProcessTable(
      ["0 0 1200 ", "4120 800 15000 C:\\tools\\cargo.exe build --release", "junk"].join("\r\n"),
    );
    assert.deepStrictEqual(rows, [
      { pid: 0, ppid: 0, cpuMs: 1200, command: "" },
      { pid: 4120, ppid: 800, cpuMs: 15000, command: "C:\\tools\\cargo.exe build --release" },
    ]);
  });
});

describe("process tree sampling", () => {
  const sample = (rows: ReturnType<typeof table>, nowMs: number, previous?: never) =>
    advanceProcessSample(previous, processTree(rows, [100]), [], nowMs);

  it("keeps only the provider and its descendants", () => {
    const tree = processTree(table({ shell: "0:00.01", build: "0:00.00" }), [100]);
    assert.deepStrictEqual(tree.map((row) => row.pid).toSorted(), [100, 101, 102, 103]);
  });

  it("counts CPU growth as progress and ignores a stalled tree", () => {
    const first = sample(table({ shell: "0:00.01", build: "0:00.00" }), NOW);
    assert.strictEqual(first.progressAtMs, undefined);
    assert.strictEqual(first.command, undefined);

    const stalled = advanceProcessSample(
      first,
      processTree(table({ shell: "0:00.01", build: "0:00.00" }), [100]),
      [],
      NOW + MIN,
    );
    assert.strictEqual(stalled.progressAtMs, undefined);

    const busy = advanceProcessSample(
      stalled,
      processTree(table({ shell: "0:00.01", build: "0:20.00" }), [100]),
      [],
      NOW + 2 * MIN,
    );
    assert.strictEqual(busy.progressAtMs, NOW + 2 * MIN);
    const idleAgain = advanceProcessSample(
      busy,
      processTree(table({ shell: "0:00.01", build: "0:20.00" }), [100]),
      [],
      NOW + 3 * MIN,
    );
    assert.strictEqual(idleAgain.progressAtMs, NOW + 2 * MIN);
  });

  it("ignores heartbeat-level CPU", () => {
    const first = sample(table({ shell: "0:00.01", build: "0:00.00" }), NOW);
    const next = advanceProcessSample(
      first,
      processTree(table({ shell: "0:00.01", build: "0:00.05" }), [100]),
      [],
      NOW + MIN,
    );
    assert.strictEqual(next.progressAtMs, undefined);
  });

  it("does not mistake a late provider helper for a command after a search exits", () => {
    const provider = { pid: 100, ppid: 1, cpuMs: 10, command: "provider" };
    const helper = { pid: 101, ppid: 100, cpuMs: 5, command: "helper --mcp" };
    const first = advanceProcessSample(undefined, [provider], [], NOW);
    const next = advanceProcessSample(first, [provider, helper], [], NOW + MIN);
    assert.strictEqual(next.command, undefined);
    assert.strictEqual(next.progressAtMs, undefined);
  });

  it("names the registered command even when it is already running at the first sample", () => {
    const rows = table({ shell: "0:00.01", build: "0:00.00" });
    const running = advanceProcessSample(
      undefined,
      processTree(rows, [100]),
      processTree(rows, [102]),
      NOW + MIN,
    );
    assert.deepStrictEqual(running.command, {
      label: "cargo build --release",
      sinceMs: NOW + MIN,
    });
  });
});

describe("deriveDelegatedTaskActivity with process evidence", () => {
  const base = {
    nowMs: NOW,
    thresholdMs: 15 * MIN,
    lastProgressAtMs: NOW - 20 * MIN,
    blocked: null,
    work: [],
    nestedProgressAtMs: [],
  } as const;

  it("treats recent CPU as progress and labels the descendant command", () => {
    const result = deriveDelegatedTaskActivity({
      ...base,
      process: {
        sampledAtMs: NOW,
        progressAtMs: NOW - MIN,
        command: { reason: "command", label: "cargo build", sinceMs: NOW - 10 * MIN },
      },
    });
    assert.strictEqual(result.state, "waiting");
    assert.strictEqual(result.reason, "command");
    assert.strictEqual(result.label, "cargo build");
    assert.strictEqual(result.progressSource, "process_cpu");
  });

  it("goes quiet when the process tree has not used CPU either", () => {
    const result = deriveDelegatedTaskActivity({
      ...base,
      process: { sampledAtMs: NOW, progressAtMs: undefined },
    });
    assert.strictEqual(result.state, "quiet");
    assert.deepStrictEqual(deriveDelegatedTaskActivity(base), result);
  });

  it("never attributes process liveness to an unrelated command record", () => {
    const result = deriveDelegatedTaskActivity({
      ...base,
      work: [{ reason: "command", label: "pnpm test", sinceMs: NOW - 30 * MIN }],
      process: {
        sampledAtMs: NOW,
        progressAtMs: NOW - MIN,
        command: { reason: "command", label: "node", sinceMs: NOW - MIN },
      },
    });
    assert.strictEqual(result.label, "node");
  });
});

describe("shared server attribution", () => {
  const names = new Set(["CURSOR_CONVERSATION_ID"]);
  const rows = table({ shell: "0:01.00", build: "0:02.00" });
  const mine = [{ pid: 100, variable: "CURSOR_CONVERSATION_ID", value: "a" }];

  it("reads markers from /proc and ps environments", () => {
    const proc = parseProcEnvironment("PATH=/bin\0CURSOR_CONVERSATION_ID=a\0", names);
    assert.strictEqual(proc.get("CURSOR_CONVERSATION_ID"), "a");
    const ps = parsePsEnvironment("  102 /bin/zsh -c x CURSOR_CONVERSATION_ID=b HOME=/h", names);
    assert.strictEqual(ps.get(102)?.get("CURSOR_CONVERSATION_ID"), "b");
  });

  it("attributes only marked descendants, never the root", () => {
    const variables = new Map([
      [100, new Map([["CURSOR_CONVERSATION_ID", "a"]])],
      [102, new Map([["CURSOR_CONVERSATION_ID", "a"]])],
      [103, new Map([["CURSOR_CONVERSATION_ID", "other"]])],
    ]);
    assert.deepStrictEqual(
      markedTree(rows, mine, variables, [], "t1").map((row) => row.pid),
      [102],
    );
  });

  it("gives no evidence when another thread claims the same marker", () => {
    const variables = new Map([[102, new Map([["CURSOR_CONVERSATION_ID", "a"]])]]);
    const claims = [{ ...mine[0]!, threadId: "t2" }];
    assert.deepStrictEqual(markedTree(rows, mine, variables, claims, "t1"), []);
  });
});
