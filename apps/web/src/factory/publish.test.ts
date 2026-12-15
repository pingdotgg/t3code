// oxlint-disable effecttsgo/node-builtin-import -- reads committed fixtures and writes to a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Result from "effect/Result";
import { afterAll, describe, expect, it } from "vite-plus/test";

import type { Run } from "../../../../factory/workflows/lib/factory-status";
import { parseOtherMac, readOtherMacs } from "../../../../factory/workflows/lib/other-macs";
import {
  publishSnapshot,
  readMacLabel,
  STATUS_BRANCH,
  toSnapshot,
} from "../../../../factory/workflows/lib/publish";
import { decodeFactoryStatus } from "./types";

const NOW = 1_800_000_000_000;
const SHA = "a".repeat(40);
const TOKEN = `ghp_${"x7Q2".repeat(8)}`;

const health = { ok: true, at: NOW, errorCategory: null };
const stored = (extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  mac: { label: "Synthetic Mac" },
  capturedAt: NOW,
  sources: { agents: health, workers: health, runs: health, crews: health, pullRequests: health },
  omitted: { agents: 0, workers: 0, runs: 0, pullRequests: 0 },
  agents: [
    {
      key: "synthetic-a",
      state: "working",
      title: "Synthetic agent title",
      lastAssistantMessage: `secret chatter ${TOKEN}`,
    },
  ],
  workers: [{ key: "synthetic-w", stage: "building", flag: null, lastMessage: "worker words" }],
  runs: [{ key: "synthetic-r", objective: "Synthetic objective", wave: 1 }],
  crews: [
    {
      id: "synthetic-crew",
      name: "Synthetic Crew",
      state: "live",
      detail: "d",
      checkedAt: NOW,
      resetsAt: null,
    },
  ],
  projects: [
    {
      key: "synthetic-almanac",
      name: "Synthetic Almanac",
      repo: "example-org/almanac",
      source: health,
      pullRequests: [
        {
          number: 7,
          title: "Synthetic PR title",
          state: "open",
          draft: false,
          branch: "factory/synthetic",
          wave: 1,
          createdAt: NOW,
          mergedAt: null,
          ci: "passing",
          gates: { verdict: "pass", security: "pending", design: "not-needed", qa: "pending" },
        },
      ],
      mergesByDay: [{ day: "2026-12-14", count: 2 }],
    },
  ],
  needsYou: [
    {
      key: "synthetic-n",
      kind: "decision",
      title: `Pick one ${TOKEN}`,
      project: null,
      since: NOW,
      choices: ["a"],
      url: "https://example.com/x",
    },
  ],
  ...extra,
});

type Call = ReadonlyArray<string>;
const fakeGh = (options: {
  branch?: boolean;
  files?: ReadonlyArray<{ name: string; sha: string }>;
  exit?: "needs-sign-in";
  raw?: Record<string, string>;
}) => {
  const calls: Array<Call> = [];
  const requests: Array<Record<string, string>> = [];
  const run: Run = async (program, args) => {
    calls.push([program, ...args]);
    const input = args[args.indexOf("--input") + 1];
    if (args.includes("--input") && input !== undefined) {
      requests.push(JSON.parse(NodeFS.readFileSync(input, "utf8")));
    }
    if (options.exit !== undefined) return { ok: false, errorCategory: options.exit };
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    const verb = args.includes("PUT") ? "PUT" : args.includes("POST") ? "POST" : "GET";
    if (path.includes("matching-refs")) {
      return {
        ok: true,
        stdout: JSON.stringify(
          options.branch === false ? [] : [{ ref: `refs/heads/${STATUS_BRANCH}` }],
        ),
      };
    }
    if (path.endsWith("git/ref/heads/main")) return { ok: true, stdout: `${SHA}\n` };
    if (verb === "GET" && args.includes(".default_branch")) return { ok: true, stdout: "main\n" };
    if (verb === "GET" && path.includes("/contents?ref=")) {
      return { ok: true, stdout: JSON.stringify(options.files ?? []) };
    }
    if (verb === "GET" && path.includes("/contents/")) {
      const name = path.split("/contents/")[1]!.split("?")[0]!;
      const body = options.raw?.[name];
      return body === undefined
        ? { ok: false, errorCategory: "failed" }
        : { ok: true, stdout: body };
    }
    return { ok: true, stdout: "" };
  };
  return { run, calls, requests };
};

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-publish-"));
const tempFolders = [folder];
afterAll(() => {
  for (const path of tempFolders) NodeFS.rmSync(path, { recursive: true, force: true });
});
const publish = (run: Run, doc: unknown = stored(), lastPublishedAt = 0, now = NOW) =>
  publishSnapshot({ run, label: "mbp", stored: doc, lastPublishedAt, now, folder });
const put = (calls: ReadonlyArray<Call>) => calls.find((call) => call.includes("PUT"));
const sentBody = (requests: ReadonlyArray<Record<string, string>>) =>
  Buffer.from(requests[0]?.content ?? "", "base64").toString("utf8");

describe("publishSnapshot", () => {
  it("updates an existing file with its sha", async () => {
    const { run, calls, requests } = fakeGh({
      files: [{ name: "mbp.json", sha: "b".repeat(40) }],
    });
    expect(await publish(run)).toEqual({ published: true, created: false, capturedAt: NOW });
    expect(put(calls)).toContain("repos/Rla102277/ArchambaultAi/contents/mbp.json");
    expect(requests[0]).toMatchObject({ sha: "b".repeat(40), branch: STATUS_BRANCH });
    // The document travels in a file, never in arguments another account can list.
    expect(calls.flat().some((arg) => arg.includes(requests[0]!.content!))).toBe(false);
    expect(calls.flat().some((arg) => arg.startsWith("content="))).toBe(false);
    expect(NodeFS.readdirSync(folder)).toEqual([]);
  });

  it("makes a looser existing folder private, and refuses one it cannot trust", async () => {
    const loose = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-loose-"));
    tempFolders.push(loose);
    NodeFS.chmodSync(loose, 0o777);
    const { run } = fakeGh({});
    const result = await publishSnapshot({
      run,
      label: "mbp",
      stored: stored(),
      lastPublishedAt: 0,
      now: NOW,
      folder: loose,
    });
    expect(result.published).toBe(true);
    expect(NodeFS.statSync(loose).mode & 0o077).toBe(0);
    const file = NodePath.join(loose, "not-a-folder");
    NodeFS.writeFileSync(file, "");
    // A file where the folder should be, and a folder below a file: mkdir or stat throws.
    for (const where of [file, NodePath.join(file, "below")]) {
      const refused = await publishSnapshot({
        run,
        label: "mbp",
        stored: stored(),
        lastPublishedAt: 0,
        now: NOW,
        folder: where,
      });
      expect(refused).toEqual({ published: false, reason: "unsafe-folder" });
    }
  });

  it("keeps the request file private, uniquely named, and removes it on every ending", async () => {
    const seen: Array<{ name: string; mode: number }> = [];
    const watching =
      (end: "ok" | "fail" | "throw"): Run =>
      async (program, args) => {
        const input = args[args.indexOf("--input") + 1];
        if (args.includes("--input") && input !== undefined) {
          seen.push({ name: NodePath.basename(input), mode: NodeFS.statSync(input).mode & 0o777 });
          if (end === "throw") throw new Error(TOKEN);
          if (end === "fail") return { ok: false, errorCategory: "failed" };
          return { ok: true, stdout: "" };
        }
        return fakeGh({ files: [] }).run(program, args);
      };
    for (const end of ["ok", "fail", "throw"] as const) {
      await publish(watching(end));
      expect(NodeFS.readdirSync(folder)).toEqual([]);
    }
    expect(seen).toHaveLength(3);
    for (const { name, mode } of seen) {
      expect(mode).toBe(0o600);
      expect(name).toMatch(/^\.publish\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/);
    }
    expect(new Set(seen.map((entry) => entry.name)).size).toBe(3);
  });

  it("creates the file, and the branch when it is absent", async () => {
    const { run, calls, requests } = fakeGh({ branch: false });
    expect(await publish(run)).toEqual({ published: true, created: true, capturedAt: NOW });
    expect(requests[0]).not.toHaveProperty("sha");
    const post = calls.find((call) => call.includes("POST"))!;
    expect(post).toContain(`ref=refs/heads/${STATUS_BRANCH}`);
    expect(post).toContain(`sha=${SHA}`);
  });

  it("reports gh exit 4 as needs-sign-in and does not throw", async () => {
    const { run } = fakeGh({ exit: "needs-sign-in" });
    expect(await publish(run)).toEqual({ published: false, reason: "needs-sign-in" });
  });

  it("never rejects when the runner does", async () => {
    const run: Run = () => Promise.reject(new Error(TOKEN));
    expect(await publish(run)).toEqual({ published: false, reason: "failed" });
  });

  it("refuses non-JSON, oversized and wrong-shape values without calling gh", async () => {
    const { run, calls } = fakeGh({});
    expect(await publish(run, "{not json")).toEqual({ published: false, reason: "invalid" });
    expect(await publish(run, "x".repeat(300_000))).toEqual({
      published: false,
      reason: "too-large",
    });
    expect(await publish(run, { schemaVersion: 2 })).toEqual({
      published: false,
      reason: "invalid",
    });
    const huge = stored({
      needsYou: Array.from({ length: 2_000 }, (_, i) => ({
        kind: "blocked",
        title: `t${i}`.repeat(20),
        project: null,
        since: NOW,
      })),
    });
    expect(await publish(run, huge)).toEqual({ published: false, reason: "too-large" });
    expect(calls).toEqual([]);
  });

  it("skips synthetic documents and ones that are not newer", async () => {
    const { run, calls } = fakeGh({});
    expect(await publish(run, stored({ synthetic: true }))).toEqual({
      published: false,
      reason: "synthetic",
    });
    expect(await publish(run, stored(), NOW)).toEqual({ published: false, reason: "not-newer" });
    expect(calls).toEqual([]);
  });

  it("refuses a capturedAt far in the future and reports the checked time", async () => {
    const { run, calls } = fakeGh({});
    const future = stored({ capturedAt: NOW + 10 * 60_000 });
    expect(await publish(run, future)).toEqual({ published: false, reason: "invalid" });
    expect(calls).toEqual([]);
    expect(await publish(run, stored({ capturedAt: NOW + 60_000 }))).toMatchObject({
      published: true,
      capturedAt: NOW + 60_000,
    });
  });

  it("counts the size limit in bytes", async () => {
    const { run, calls } = fakeGh({});
    // 100,000 characters of 3 bytes each is over 256 KB, though under it as a count of characters.
    expect(await publish(run, "\u20ac".repeat(100_000))).toEqual({
      published: false,
      reason: "too-large",
    });
    expect(calls).toEqual([]);
  });

  it("refuses a default branch name with dots that climb", async () => {
    const run: Run = async (_program, args) => {
      if (args.some((arg) => arg.includes("matching-refs"))) return { ok: true, stdout: "[]" };
      return { ok: true, stdout: "a/../b\n" };
    };
    expect(await publish(run)).toEqual({ published: false, reason: "bad-output" });
  });

  it("sends no token, message text or link, and leaks nothing in the result", async () => {
    const { run, calls, requests } = fakeGh({});
    const result = await publish(run);
    const body = sentBody(requests);
    expect(JSON.stringify([calls, result]) + body).not.toContain(TOKEN);
    expect(body).not.toContain("secret chatter");
    expect(body).not.toContain("worker words");
    expect(body).not.toContain("example.com");
    expect(body).toContain("Pick one");
    expect(calls.every((call) => call[0] === "gh" && call[1] === "api")).toBe(true);
  });
});

describe("snapshot", () => {
  it("keeps only fixed words and day patterns", () => {
    const messy = stored({
      crews: [
        { id: "c", name: "C", state: "<script>", checkedAt: NOW, resetsAt: null },
        { id: "d", name: "D", state: "capped", checkedAt: NOW, resetsAt: null },
      ],
      needsYou: [{ kind: "free text", title: "t", project: null, since: NOW }],
      sources: { agents: { ok: false, at: NOW, errorCategory: "anything at all" } },
    });
    const snapshot = toSnapshot(messy, "mbp")!;
    expect(snapshot.crews.map((crew) => crew.state)).toEqual(["capped"]);
    expect(snapshot.needsYou).toEqual([]);
    expect(snapshot.sources.agents!.errorCategory).toBeNull();
    const days = stored();
    (days.projects[0] as { mergesByDay: unknown }).mergesByDay = [
      { day: "yesterday", count: 1 },
      { day: "2026-12-14", count: 2 },
    ];
    expect(toSnapshot(days, "mbp")!.projects[0]!.mergesByDay).toEqual([
      { day: "2026-12-14", count: 2 },
    ]);
  });

  it("fits the contract's Mac and keeps counts and gates", () => {
    const snapshot = toSnapshot(stored(), "mbp")!;
    expect(snapshot.counts.agents.working).toBe(1);
    expect(snapshot.projects[0]!.pullRequests[0]!.gates!.verdict).toBe("pass");
    const fixture = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(import.meta.dirname, "fixtures/factory-status.synthetic.json"),
        "utf8",
      ),
    );
    const doc = { ...fixture, macs: [snapshot.mac] };
    expect(Result.isSuccess(decodeFactoryStatus(JSON.stringify(doc)))).toBe(true);
  });
});

describe("readMacLabel", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-mac-"));
  const folder = NodePath.join(home, ".infinitearch", "factory");
  NodeFS.mkdirSync(folder, { recursive: true });
  it("accepts only [a-z0-9-]{1,24}", async () => {
    expect(await readMacLabel(home)).toBeUndefined();
    NodeFS.writeFileSync(
      NodePath.join(folder, "projects.json"),
      JSON.stringify({ mac: "A name for this Mac" }),
    );
    expect(await readMacLabel(home)).toBeUndefined();
    NodeFS.writeFileSync(NodePath.join(folder, "projects.json"), JSON.stringify({ mac: "mini-2" }));
    expect(await readMacLabel(home)).toBe("mini-2");
    NodeFS.writeFileSync(
      NodePath.join(folder, "mac.json"),
      JSON.stringify({ label: "Example-MBP.local" }),
    );
    expect(await readMacLabel(home)).toBe("mini-2");
    NodeFS.writeFileSync(NodePath.join(folder, "mac.json"), JSON.stringify({ label: "mbp" }));
    expect(await readMacLabel(home)).toBe("mbp");
  });
  afterAll(() => NodeFS.rmSync(home, { recursive: true, force: true }));
});

describe("readOtherMacs", () => {
  const published = (label: string, at: number) =>
    JSON.stringify(toSnapshot(stored({ capturedAt: at }), label));

  it("reads the other labels with their age and leaves bad files out", async () => {
    const { run, calls } = fakeGh({
      files: [
        { name: "mbp.json", sha: SHA },
        { name: "mini.json", sha: SHA },
        { name: "studio.json", sha: SHA },
        { name: "Bad Name.json", sha: SHA },
        { name: "README.md", sha: SHA },
      ],
      raw: { "mini.json": published("mini", NOW - 120_000), "studio.json": "{not json" },
    });
    const result = await readOtherMacs({
      run,
      self: "mbp",
      known: ["mini", "studio"],
      now: NOW,
    });
    expect(result.ok && result.macs.map((entry) => [entry.mac.label, entry.ageMs])).toEqual([
      ["mini", 120_000],
    ]);
    expect(calls.flat().some((arg) => arg.includes("mbp.json?ref"))).toBe(false);
  });

  it("rebuilds an untrusted file from known keys and survives hostile ones", () => {
    const good = JSON.parse(published("mini", NOW - 1_000));
    const hostile = {
      ...good,
      extra: { deep: "x" },
      counts: { ...good.counts, agents: { working: "many", sneaky: 5 } },
      crews: [{ id: TOKEN, name: 7, state: "weird" }],
      needsYou: [{ kind: "decision", title: `t ${TOKEN}`, project: 3, since: -4, url: "x" }],
      projects: "nope",
    };
    const read = parseOtherMac("mini.json", JSON.stringify(hostile), NOW)!;
    const snapshot = read.snapshot as unknown as Record<string, unknown>;
    expect(snapshot).not.toHaveProperty("extra");
    expect(Object.keys(read).sort()).toEqual(["ageMs", "mac", "snapshot"]);
    expect(Object.keys(read.mac).sort()).toEqual([
      "crewsSignedIn",
      "installDone",
      "kitCommit",
      "label",
      "orcaVersion",
      "snapshotAt",
    ]);
    expect(Object.keys(read.snapshot).sort()).toEqual([
      "capturedAt",
      "counts",
      "crews",
      "mac",
      "mergeQueue",
      "needsYou",
      "projects",
      "schemaVersion",
      "sources",
    ]);
    expect(read.snapshot.counts.agents).not.toHaveProperty("sneaky");
    expect(read.snapshot.counts.agents.working).toBe(0);
    expect(read.snapshot.crews).toEqual([]);
    expect(read.snapshot.projects).toEqual([]);
    expect(read.snapshot.needsYou[0]).not.toHaveProperty("url");
    expect(JSON.stringify(read)).not.toContain(TOKEN);
  });

  it("refuses wrong types and a 64 KB file of nested brackets without throwing", () => {
    const nested = "[".repeat(60_000) + "]".repeat(60_000);
    expect(parseOtherMac("mini.json", nested, NOW)).toBeUndefined();
    const inside = `{"schemaVersion":1,"mac":{"label":"mini","snapshotAt":${NOW}},"capturedAt":${NOW},"needsYou":${nested.slice(0, 30_000)}${"]".repeat(30_000)}}`;
    expect(parseOtherMac("mini.json", inside, NOW)!.snapshot.needsYou).toEqual([]);
    expect(parseOtherMac("mini.json", '{"schemaVersion":"1"}', NOW)).toBeUndefined();
    expect(parseOtherMac("mini.json", "[]", NOW)).toBeUndefined();
    expect(parseOtherMac("mini.json", published("mini", NOW), NOW)!.mac.label).toBe("mini");
  });

  it("keeps the good files when one is bad", async () => {
    const { run } = fakeGh({
      files: [
        { name: "a.json", sha: SHA },
        { name: "b.json", sha: SHA },
      ],
      raw: { "a.json": "[".repeat(60_000), "b.json": published("b", NOW) },
    });
    const result = await readOtherMacs({ run, self: "mbp", known: ["a", "b"], now: NOW });
    expect(result.ok && result.macs.map((entry) => entry.mac.label)).toEqual(["b"]);
  });

  it("fails by category and rejects a file named for another Mac", async () => {
    expect(
      await readOtherMacs({
        run: fakeGh({ exit: "needs-sign-in" }).run,
        self: "mbp",
        known: [],
        now: NOW,
      }),
    ).toEqual({
      ok: false,
      errorCategory: "needs-sign-in",
    });
    expect(parseOtherMac("mini.json", published("studio", NOW), NOW)).toBeUndefined();
    expect(parseOtherMac("mini.json", published("mini", NOW + 5_000), NOW)!.ageMs).toBe(0);
    expect(parseOtherMac("mini.json", published("mini", NOW + 10 * 60_000), NOW)).toBeUndefined();
    expect(
      parseOtherMac("mini.json", published("mini", NOW - 400 * 86_400_000), NOW),
    ).toBeUndefined();
    expect(parseOtherMac("mini.json", published("mini", 1.5), NOW)).toBeUndefined();
  });
});
