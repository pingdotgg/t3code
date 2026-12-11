import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  attributeSessionsToInitiatives,
  sessionIdFromTranscriptPath,
  type TranscriptCwdCache,
} from "./usageInitiativeAttribution.ts";

const cwdLine = (cwd: string) => `${JSON.stringify({ cwd })}\n`;
const started = "2026-12-11T12:00:00Z";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-attribution-" });
  const root = path.join(temp, "initiatives");
  const project = path.join(temp, "projects", "project");
  const write = (file: string, content: string) =>
    fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(file, content)));
  const live = (
    slug: string,
    overrides: {
      readonly orchestratorSession?: string;
      readonly repos?: ReadonlyArray<{ root: string; worktrees?: ReadonlyArray<string> }>;
      readonly started?: string;
    } = {},
    directory = path.join(root, ".live"),
  ) =>
    write(
      path.join(directory, `${slug}.json`),
      JSON.stringify({
        slug,
        closed: false,
        totalWave: 1,
        totalRunning: 0,
        totalSettled: 0,
        totalCostUsd: 0,
        started,
        touched: started,
        liveUntil: started,
        ...overrides,
      }),
    );
  const worktrees = (slug: string, ...worktrees: string[]) =>
    live(slug, { repos: [{ root: temp, worktrees }] });
  const pair = (
    initiative: string,
    dir: string,
    roles: unknown = {},
    directory = path.join(root, ".pairs"),
  ) =>
    write(
      path.join(directory, initiative, "record.json"),
      JSON.stringify({ initiative, dir, roles }),
    );
  const transcript = (sessionId: string, contents?: string) => {
    const transcriptPath = path.join(project, `${sessionId}.jsonl`);
    return (contents === undefined ? Effect.void : write(transcriptPath, contents)).pipe(
      Effect.as({ sessionId, transcriptPath }),
    );
  };
  return { fs, path, temp, root, project, write, live, worktrees, pair, transcript };
});

const transcriptPathCases: ReadonlyArray<readonly [string, string | undefined, string]> = [
  ["project/session.jsonl", "session", "rejects a relative project path"],
  ["//projects/project/session.jsonl", "session", "treats double POSIX slashes as a share"],
  ["/projects/project/parent/subagents/agent.jsonl", "parent", "uses the agent filename"],
  ["C:\\projects\\project\\parent\\subagents\\agent.jsonl", "parent", "requires POSIX separators"],
  ["C:\\project\\session.jsonl", "session", "rejects a project on a Windows drive"],
  ["C:\\session.jsonl", undefined, "mistakes a drive root for a project"],
  [
    "C:\\parent\\subagents\\agent.jsonl",
    undefined,
    "mistakes a drive root for a subagent's project",
  ],
  ["\\\\host\\share\\project\\session.jsonl", "session", "rejects a project on a network share"],
  ["\\\\host\\share\\session.jsonl", undefined, "mistakes a share root for a project"],
  [
    "\\\\host\\share\\parent\\subagents\\agent.jsonl",
    undefined,
    "mistakes a share root for a subagent's project",
  ],
  ["parent/subagents/agent.jsonl", undefined, "accepts a subagent path without a project"],
  ["/project/./subagents/agent.jsonl", undefined, "uses a dot component as a parent session id"],
  ["/project/../subagents/agent.jsonl", undefined, "uses a traversal component as a parent id"],
  ["/session.jsonl", undefined, "accepts a transcript directly under the filesystem root"],
  ["session.jsonl", undefined, "accepts a bare filename"],
  ["/project/.jsonl", undefined, "accepts an empty session id"],
  ["/project/session.jsonl.zst", undefined, "accepts a different extension"],
  ["/project/session.jsonl/", undefined, "accepts a directory path"],
  ["", undefined, "accepts an empty path"],
];

it.each(
  transcriptPathCases.map(([transcriptPath, sessionId, mutation]) => ({
    transcriptPath,
    sessionId,
    mutation,
  })),
)("parses transcript paths and catches an implementation that $mutation", (testCase) => {
  expect(sessionIdFromTranscriptPath(testCase.transcriptPath)).toBe(testCase.sessionId);
});

it.layer(NodeServices.layer)("session initiative attribution", (it) => {
  it.effect.each([
    { role: "driver", seat: "current" },
    { role: "driver", seat: "previous" },
    { role: "supervisor", seat: "current" },
    { role: "supervisor", seat: "previous" },
  ] as const)("keeps the $seat $role ahead of every lower-priority match", ({ role, seat }) =>
    Effect.gen(function* () {
      const { path, root, pair, live, worktrees, transcript } = yield* setup;
      const checkout = path.join(root, "checkout");
      yield* pair("seat-owner", "", {
        [role]:
          seat === "current"
            ? { session_id: "session", previous: null }
            : { session_id: "replacement", previous: [{ session_id: "session" }] },
      });
      yield* pair("pair-dir", checkout);
      yield* live("orchestrator", { orchestratorSession: "session" });
      yield* worktrees("worktree", checkout);
      const session = yield* transcript("session", cwdLine(checkout));

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(
        new Map([["session", { slug: "seat-owner", rule: "pair-seat" }]]),
      );
    }),
  );

  it.effect("keeps a previous seat when its role has no current session", () =>
    Effect.gen(function* () {
      const { path, root, transcript, write } = yield* setup;
      yield* write(
        path.join(root, ".pairs", "directory-name", "record.json"),
        JSON.stringify({
          initiative: "past-seat",
          dir: "",
          roles: { driver: null, supervisor: { previous: [{ session_id: "past" }] } },
        }),
      );
      const session = yield* transcript("past");

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(
        new Map([["past", { slug: "past-seat", rule: "pair-seat" }]]),
      );
    }),
  );

  it.effect("uses the orchestrator ahead of cwd rules and with a missing transcript", () =>
    Effect.gen(function* () {
      const { path, root, pair, live, worktrees, transcript } = yield* setup;
      const checkout = path.join(root, "checkout");
      yield* pair("empty-seat", "", { driver: { session_id: "" } });
      yield* pair("pair-dir", checkout);
      yield* worktrees("worktree", checkout);
      yield* live("running", { orchestratorSession: "session" });
      yield* live("starting", { orchestratorSession: "missing" });
      const present = yield* transcript("session", cwdLine(checkout));
      const missing = yield* transcript("missing");

      expect(yield* attributeSessionsToInitiatives(root, [present, missing])).toEqual(
        new Map([
          ["session", { slug: "running", rule: "registry-orchestrator" }],
          ["missing", { slug: "starting", rule: "registry-orchestrator" }],
        ]),
      );
    }),
  );

  it.effect("prefers a nested worktree to its newer parent and the pair's repo root", () =>
    Effect.gen(function* () {
      const { path, temp, root, live, pair, transcript } = yield* setup;
      const repo = path.join(temp, "repo");
      const parent = path.join(repo, "worktrees");
      const child = path.join(parent, "feature");
      yield* pair("pair-root", repo);
      yield* live("a-parent", { repos: [{ root: repo, worktrees: [parent] }] });
      yield* live("b-child", {
        repos: [{ root: temp }, { root: repo, worktrees: [child] }],
        started: "2026-12-11T10:00:00Z",
      });
      const nested = yield* transcript("nested", cwdLine(path.join(child, "src")));
      const pairOnly = yield* transcript("pair-only", cwdLine(repo));

      expect(yield* attributeSessionsToInitiatives(root, [nested, pairOnly])).toEqual(
        new Map([
          ["nested", { slug: "b-child", rule: "registry-worktree" }],
          ["pair-only", { slug: "pair-root", rule: "pair-dir" }],
        ]),
      );
    }),
  );

  it.effect("uses a registered worktree ahead of the enclosing initiative directory", () =>
    Effect.gen(function* () {
      const { path, root, worktrees, transcript } = yield* setup;
      const checkout = path.join(root, "directory", "checkout");
      yield* worktrees("worktree-owner", checkout);
      const session = yield* transcript("in-worktree", cwdLine(checkout));

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(
        new Map([["in-worktree", { slug: "worktree-owner", rule: "registry-worktree" }]]),
      );
    }),
  );

  it.effect("breaks equal worktree matches by the latest instant across time zones", () =>
    Effect.gen(function* () {
      const { path, temp, root, live, transcript } = yield* setup;
      const checkout = path.join(temp, "checkout");
      const repos = [{ root: temp, worktrees: [checkout] }];
      yield* live("a-older", { repos, started: "2026-12-11T13:00:00+02:00" });
      yield* live("b-newer", { repos, started: "2026-12-11T06:00:00-06:00" });
      yield* live("c-oldest", { repos, started: "2026-12-11T10:00:00Z" });
      const session = yield* transcript("tied", cwdLine(checkout));

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(
        new Map([["tied", { slug: "b-newer", rule: "registry-worktree" }]]),
      );
    }),
  );

  it.effect(
    "prefers a pair dir to an initiative dir and falls through when it does not match",
    () =>
      Effect.gen(function* () {
        const { path, root, pair, transcript } = yield* setup;
        const shared = path.join(root, "directory", "checkout");
        yield* pair("pair", shared);
        const overlapping = yield* transcript("pair-dir", cwdLine(path.join(shared, "src")));
        const sibling = yield* transcript("sibling", cwdLine(`${shared}-sibling`));
        const initiative = yield* transcript("initiative", cwdLine(path.join(root, "directory")));
        const atRoot = yield* transcript("at-root", cwdLine(root));
        const hidden = yield* transcript("hidden", cwdLine(path.join(root, ".pairs", "pair")));
        const outside = yield* transcript("outside", cwdLine(`${root}-elsewhere/directory`));

        expect(
          yield* attributeSessionsToInitiatives(root, [
            overlapping,
            sibling,
            initiative,
            atRoot,
            hidden,
            outside,
          ]),
        ).toEqual(
          new Map([
            ["pair-dir", { slug: "pair", rule: "pair-dir" }],
            ["sibling", { slug: "directory", rule: "initiative-dir" }],
            ["initiative", { slug: "directory", rule: "initiative-dir" }],
          ]),
        );
      }),
  );

  it.effect(
    "matches normalized cwd, worktree and pair paths without matching sibling prefixes",
    () =>
      Effect.gen(function* () {
        const { fs, path, temp, root, pair, worktrees, transcript } = yield* setup;
        const checkout = path.join(temp, "checkout");
        const worktree = path.join(checkout, "tree");
        const worktreeAlias = path.join(temp, "tree-link");
        const pairAlias = path.join(temp, "pair-link");
        const cwdAlias = path.join(temp, "cwd-link");
        yield* fs.makeDirectory(path.join(worktree, "src"), { recursive: true });
        yield* fs.makeDirectory(path.join(checkout, "tree-elsewhere"));
        yield* fs.symlink(worktree, worktreeAlias);
        yield* fs.symlink(checkout, pairAlias);
        yield* fs.symlink(checkout, cwdAlias);
        yield* worktrees("worktree", worktreeAlias);
        yield* pair("pair", pairAlias);
        const tree = yield* transcript("tree", cwdLine(path.join(cwdAlias, "tree", "src")));
        const sibling = yield* transcript("pair", cwdLine(path.join(checkout, "tree-elsewhere")));

        expect(yield* attributeSessionsToInitiatives(root, [tree, sibling])).toEqual(
          new Map([
            ["tree", { slug: "worktree", rule: "registry-worktree" }],
            ["pair", { slug: "pair", rule: "pair-dir" }],
          ]),
        );
      }),
  );

  it.effect("uses the first cwd string, after malformed and non-string transcript lines", () =>
    Effect.gen(function* () {
      const { path, root, transcript } = yield* setup;
      const first = path.join(root, 'first "quoted"', "é");
      const second = path.join(root, "second");
      const session = yield* transcript(
        "later-line",
        '{\n{"cwd":23}\n{"text":"a \\"cwd\\" in text"}\n' + cwdLine(first) + cwdLine(second),
      );

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(
        new Map([["later-line", { slug: 'first "quoted"', rule: "initiative-dir" }]]),
      );
    }),
  );

  it.effect("uses an escaped cwd key ahead of a later literal cwd key", () =>
    Effect.gen(function* () {
      const { path, root, transcript } = yield* setup;
      const first = path.join(root, "escaped");
      const later = path.join(root, "later");
      const session = yield* transcript(
        "escaped-key",
        `{"c\\u0077d":${JSON.stringify(first)}}\n` + cwdLine(later),
      );

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(
        new Map([["escaped-key", { slug: "escaped", rule: "initiative-dir" }]]),
      );
    }),
  );

  it.effect("takes a cwd ending at 64 KiB and skips a string extending one byte farther", () =>
    Effect.gen(function* () {
      const { path, root, transcript } = yield* setup;
      const cwd = path.join(root, "at-limit");
      const field = `{"cwd":${JSON.stringify(cwd)}`;
      const overhead = Buffer.byteLength(`{"text":""}\n${field}`);
      const pad = (extra: number) =>
        `{"text":"${"é".repeat(Math.floor((65536 - overhead + extra) / 2))}${"x".repeat((65536 - overhead + extra) % 2)}"}\n`;
      const exact = yield* transcript("exact", `${pad(0)}${field},"rest":"value"}\n`);
      const beyond = yield* transcript("beyond", `${pad(1)}${field},"rest":"value"}\n`);

      expect(yield* attributeSessionsToInitiatives(root, [exact, beyond])).toEqual(
        new Map([["exact", { slug: "at-limit", rule: "initiative-dir" }]]),
      );
    }),
  );

  it.effect("uses the parent's seat or cwd and ignores cwd in a subagent file", () =>
    Effect.gen(function* () {
      const { path, root, project, pair, transcript, write } = yield* setup;
      const parent = yield* transcript("parent", cwdLine(path.join(root, "parent-dir")));
      yield* pair("parent-seat", "", { supervisor: { session_id: "seated-parent" } });
      const child = (parentId: string) =>
        path.join(project, parentId, "subagents", "agent-child.jsonl");
      for (const parentId of ["parent", "seated-parent", "missing-parent"]) {
        yield* write(child(parentId), cwdLine(path.join(root, "wrong-child-dir")));
      }

      expect(
        yield* attributeSessionsToInitiatives(root, [
          { sessionId: "cwd-child", transcriptPath: child("parent") },
          { sessionId: "seat-child", transcriptPath: child("seated-parent") },
          { sessionId: "missing-parent", transcriptPath: child("missing-parent") },
          parent,
        ]),
      ).toEqual(
        new Map([
          ["parent", { slug: "parent-dir", rule: "initiative-dir" }],
          ["seated-parent", { slug: "parent-seat", rule: "pair-seat" }],
        ]),
      );
    }),
  );

  it.effect("omits unmatched, empty, missing, and non-transcript paths", () =>
    Effect.gen(function* () {
      const { path, temp, root, transcript, write } = yield* setup;
      const outside = yield* transcript("outside", cwdLine(path.join(temp, "elsewhere")));
      const empty = yield* transcript("empty", "");
      const missing = yield* transcript("missing");
      const metadata = path.join(temp, "project", "session.json");
      yield* write(metadata, cwdLine(path.join(root, "wrong")));

      expect(
        yield* attributeSessionsToInitiatives(root, [
          outside,
          empty,
          missing,
          { sessionId: "metadata", transcriptPath: metadata },
          { sessionId: "empty-path", transcriptPath: "" },
        ]),
      ).toEqual(new Map());
      expect(yield* attributeSessionsToInitiatives(root, [])).toEqual(new Map());
    }),
  );

  it.effect("keeps an empty first cwd unknown and does not use a later cwd", () =>
    Effect.gen(function* () {
      const { path, root, transcript } = yield* setup;
      const session = yield* transcript(
        "empty-cwd",
        cwdLine("") + cwdLine(path.join(root, "later")),
      );

      expect(yield* attributeSessionsToInitiatives(root, [session])).toEqual(new Map());
    }),
  );

  it.effect(
    "keeps the first attribution per session and reads fresh state on concurrent calls",
    () =>
      Effect.gen(function* () {
        const { fs, path, temp, root, project, transcript, write } = yield* setup;
        const first = yield* transcript("session", cwdLine(path.join(root, "first")));
        const secondPath = path.join(temp, "other-project", "session.jsonl");
        yield* write(secondPath, cwdLine(path.join(root, "second")));
        const second = { sessionId: "session", transcriptPath: secondPath };
        const opened: string[] = [];
        const recording = FileSystem.make({
          ...fs,
          open: (file, options) =>
            Effect.sync(() => opened.push(file)).pipe(Effect.andThen(fs.open(file, options))),
        });
        const result = yield* attributeSessionsToInitiatives(root, [first, second]).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
        );
        expect(result).toEqual(new Map([["session", { slug: "first", rule: "initiative-dir" }]]));
        expect(opened.map((file) => path.basename(file))).toEqual(["session.jsonl"]);
        yield* write(path.join(project, "session.jsonl"), cwdLine(path.join(root, "changed")));

        expect(
          yield* Effect.all(
            [
              attributeSessionsToInitiatives(root, [first, second]),
              attributeSessionsToInitiatives(root, [second, first]),
            ],
            { concurrency: 2 },
          ),
        ).toEqual([
          new Map([["session", { slug: "changed", rule: "initiative-dir" }]]),
          new Map([["session", { slug: "second", rule: "initiative-dir" }]]),
        ]);
      }),
  );

  it.effect(
    "reads an unchanged transcript once across scans and again after its mtime changes",
    () =>
      Effect.gen(function* () {
        const { fs, path, root, transcript } = yield* setup;
        const session = yield* transcript("session", cwdLine(path.join(root, "alpha")));
        const opened: string[] = [];
        const recording = FileSystem.make({
          ...fs,
          open: (file, options) =>
            Effect.sync(() => opened.push(file)).pipe(Effect.andThen(fs.open(file, options))),
        });
        const cache: TranscriptCwdCache = new Map();
        const scan = attributeSessionsToInitiatives(root, [session], cache).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
        );
        const expected = new Map([["session", { slug: "alpha", rule: "initiative-dir" }]]);

        expect(yield* scan).toEqual(expected);
        expect(yield* scan).toEqual(expected);
        expect(opened).toHaveLength(1);

        const instant = (ms: number) => DateTime.toDateUtc(DateTime.makeUnsafe(ms));
        yield* fs.utimes(session.transcriptPath, instant(1_000), instant(2_000));
        expect(yield* scan).toEqual(expected);
        expect(opened).toHaveLength(2);
      }),
  );

  it.effect("does not read a later duplicate when the first transcript has no cwd", () =>
    Effect.gen(function* () {
      const { path, temp, root, transcript, write } = yield* setup;
      const first = yield* transcript("session", "");
      const secondPath = path.join(temp, "other-project", "session.jsonl");
      yield* write(secondPath, cwdLine(path.join(root, "second")));

      expect(
        yield* attributeSessionsToInitiatives(root, [
          first,
          { ...first, transcriptPath: secondPath },
        ]),
      ).toEqual(new Map());
    }),
  );

  it.effect.each(["invalid JSON", "invalid fields", "directory in place of file"] as const)(
    "skips registry and pair entries with %s while keeping healthy matches",
    (fault) =>
      Effect.gen(function* () {
        const { fs, path, root, write, live, pair, transcript } = yield* setup;
        const badLive = path.join(root, ".live", "a-bad.json");
        const badPair = path.join(root, ".pairs", "a-bad", "record.json");
        if (fault === "directory in place of file") {
          yield* fs.makeDirectory(badLive, { recursive: true });
          yield* fs.makeDirectory(badPair, { recursive: true });
        } else {
          yield* write(
            badLive,
            fault === "invalid JSON" ? "{" : '{"orchestratorSession":"live-session","slug":1}',
          );
          yield* write(
            badPair,
            fault === "invalid JSON"
              ? "{"
              : '{"initiative":"wrong","dir":"","roles":{"driver":{"session_id":"pair-session","previous":"bad"}}}',
          );
        }
        yield* fs.makeDirectory(path.join(root, ".pairs", "a-missing"));
        yield* live("good-live", { orchestratorSession: "live-session" });
        yield* pair("good-pair", "", { driver: { session_id: "pair-session" } });
        const orchestrator = yield* transcript("live-session");
        const seat = yield* transcript("pair-session");

        expect(yield* attributeSessionsToInitiatives(root, [orchestrator, seat])).toEqual(
          new Map([
            ["live-session", { slug: "good-live", rule: "registry-orchestrator" }],
            ["pair-session", { slug: "good-pair", rule: "pair-seat" }],
          ]),
        );
      }),
  );

  it.effect("skips read failures after registry files have resolved", () =>
    Effect.gen(function* () {
      const { fs, path, root, live, pair, transcript } = yield* setup;
      yield* live("a-unreadable", { orchestratorSession: "orchestrator" });
      yield* pair("a-unreadable", "", { driver: { session_id: "seat" } });
      yield* live("good-live", { orchestratorSession: "orchestrator" });
      yield* pair("good-pair", "", { driver: { session_id: "seat" } });
      const orchestrator = yield* transcript("orchestrator");
      const seat = yield* transcript("seat");
      const failedReads = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (file) =>
          path.basename(file) === "a-unreadable.json" ||
          path.basename(path.dirname(file)) === "a-unreadable"
            ? fs.readFileString(path.join(root, "vanished"))
            : fs.readFileString(file),
      });

      expect(
        yield* attributeSessionsToInitiatives(root, [orchestrator, seat]).pipe(
          Effect.provideService(FileSystem.FileSystem, failedReads),
        ),
      ).toEqual(
        new Map([
          ["orchestrator", { slug: "good-live", rule: "registry-orchestrator" }],
          ["seat", { slug: "good-pair", rule: "pair-seat" }],
        ]),
      );
    }),
  );

  it.effect.each(["registry directories", "record files", "pair entry directory"] as const)(
    "skips %s symlinked outside the initiatives root",
    (location) =>
      Effect.gen(function* () {
        const { fs, path, temp, root, live, pair, transcript } = yield* setup;
        const outside = `${root}-outside`;
        const liveDir = path.join(root, ".live");
        const pairDir = path.join(root, ".pairs");
        const externalLive = path.join(outside, "live");
        const externalPairs = path.join(outside, "pairs");
        yield* live("outside-live", { orchestratorSession: "external-live" }, externalLive);
        yield* pair("outside-pair", "", { driver: { session_id: "external-pair" } }, externalPairs);
        yield* fs.makeDirectory(root, { recursive: true });
        if (location === "registry directories") {
          yield* fs.symlink(externalLive, liveDir);
          yield* fs.symlink(externalPairs, pairDir);
        } else {
          yield* fs.makeDirectory(liveDir);
          yield* fs.makeDirectory(pairDir);
          yield* fs.symlink(
            path.join(externalLive, "outside-live.json"),
            path.join(liveDir, "out.json"),
          );
          const entry = path.join(pairDir, "out");
          if (location === "pair entry directory") {
            yield* fs.symlink(path.join(externalPairs, "outside-pair"), entry);
          } else {
            yield* fs.makeDirectory(entry);
            yield* fs.symlink(
              path.join(externalPairs, "outside-pair", "record.json"),
              path.join(entry, "record.json"),
            );
          }
        }
        const externalSeat = yield* transcript(
          "external-pair",
          cwdLine(path.join(root, "fallback")),
        );
        const externalOrchestrator = yield* transcript("external-live");
        const unmatched = yield* transcript("unmatched", cwdLine(temp));

        expect(
          yield* attributeSessionsToInitiatives(root, [
            externalSeat,
            externalOrchestrator,
            unmatched,
          ]),
        ).toEqual(new Map([["external-pair", { slug: "fallback", rule: "initiative-dir" }]]));
      }),
  );

  it.effect("uses registry files that resolve inside a symlinked initiatives root", () =>
    Effect.gen(function* () {
      const { fs, path, temp, root, live, pair, transcript } = yield* setup;
      const liveDir = path.join(root, "registry");
      const pairDir = path.join(root, "pair-registry");
      yield* live("internal-live", { orchestratorSession: "orchestrator" }, liveDir);
      yield* pair("internal-pair", "", { driver: { session_id: "seat" } }, pairDir);
      yield* fs.symlink(liveDir, path.join(root, ".live"));
      yield* fs.symlink(pairDir, path.join(root, ".pairs"));
      const alias = path.join(temp, "initiatives-alias");
      yield* fs.symlink(root, alias);
      const orchestrator = yield* transcript("orchestrator");
      const seat = yield* transcript("seat");

      expect(yield* attributeSessionsToInitiatives(alias, [orchestrator, seat])).toEqual(
        new Map([
          ["orchestrator", { slug: "internal-live", rule: "registry-orchestrator" }],
          ["seat", { slug: "internal-pair", rule: "pair-seat" }],
        ]),
      );
    }),
  );
});
