import * as Queue from "effect/Queue";
import { MemoryLander, MemoryLanderHooks } from "./MemoryLander.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { memoryGit } from "./git.ts";
import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  KinAgentId,
  KinChatId,
  KinMemoryItemId,
  KinOrgId,
  KinPersonId,
  type MemoryItemHead,
  VcsProcessSpawnError,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Persistence from "../persistence/KinPersistence.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as Vcs from "../../vcs/VcsProcess.ts";
import * as Memory from "./Memory.ts";
import { MemoryConfig } from "./MemoryConfig.ts";
import * as Writer from "./MemoryWriter.ts";
import * as Scan from "./secretScan.ts";
import { journalEntry } from "./journal.ts";
import { FIXTURE_QUOTE, FIXTURE_SAID, fixtureItem } from "./__fixtures__/items.ts";
import {
  authorise,
  fingerprint,
  reaches,
  storedLabels,
  suggest,
  visibility,
} from "./sensitivity.ts";

const orgId = KinOrgId.make("fixture-org");
const agentId = KinAgentId.make("fixture-lead");
const gitLayer = Vcs.layer.pipe(Layer.provide(NodeServices.layer));
it.live.each([
  "supersede-retry",
  "update-provenance",
  "undo-created",
  "undo-coding-agent",
  "undo",
  "recovered-commit",
  "lost-session-retry",
  "two-leads",
  "two-leads-same-path",
  "two-leads-same-id",
  "recovery-after-other-commit",
  "prompt-snapshot-stale-head",
  "owner-rules-cas",
  "owner-rules-missing",
  "owner-rules-oversized",
  "owner-rules-no-publication",
  "journal-protected-push",
  "journal-offline-push",
  "journal-push-race",
  "journal-push-conflict",
  "journal-push-rewritten",
  "completed",
  "failed",
  "blocked",
  "scan unavailable",
  "scan limit",
  "forged",
  "conflict",
  "B1-shadow",
  "B2-anchor",
  "B3-execution",
  "B4-pushurl",
  "B5-journal",
  "B6-owner-open",
  "B6-owner-closed",
  "B6-agent-own",
  "B7-identity",
  "P3-object",
  "P4-journal",
  "P6-malformed",
  "P7-crash",
  "P8-lost-writer",
  "P9-shadow",
  "P11-unpushed-shadow",
  "P10-lost-git-dir",
  "sha256",
  "owner-keep",
  "owner-other-item-keep",
  "owner-drop-keep",
  "owner-chat-keep",
  "agent-keep",
  "review-default",
  "review-null",
  "credentials",
  "read-during-record",
  "deferral-plain-remind",
  "H3-packed-ref",
  "M1-unanchored",
  "M2-nondescendant",
  "M4-modes",
  "tree-substitution",
  "besides",
] as const)("writer real git: %s", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const vcs = yield* Vcs.VcsProcess;
    const tmp = yield* fs.makeTempDirectoryScoped();
    const root = yield* fs.realPath(tmp);
    const source = `${root}/seed`;
    const remote = `${root}/remote.git`;
    yield* fs.makeDirectory(source);
    const git = Effect.fn("WriterTest.git")((cwd: string, args: ReadonlyArray<string>) =>
      vcs
        .run({ operation: "test.writer", command: "git", cwd, args })
        .pipe(Effect.map((r) => r.stdout.trim())),
    );
    const commit = (cwd: string) =>
      git(cwd, [
        "-c",
        "user.name=Fixture Bot",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      ]);
    yield* git(source, [
      "init",
      "-b",
      "main",
      ...(scenario === "sha256" ? ["--object-format=sha256"] : []),
    ]);
    yield* fs.writeFileString(`${source}/rules.md`, "Invented rules\n");
    yield* fs.writeFileString(`${source}/INDEX.md`, "As of 2026-11-08T00:00:00.000Z\n");
    if (
      scenario.startsWith("B6") ||
      scenario.endsWith("-keep") ||
      scenario === "P3-object" ||
      scenario === "supersede-retry" ||
      scenario === "update-provenance" ||
      scenario === "undo" ||
      scenario === "P6-malformed"
    ) {
      yield* fs.makeDirectory(`${source}/claims`);
      yield* fs.writeFileString(
        `${source}/claims/existing.md`,
        scenario === "P6-malformed"
          ? "---\nid: [\n---\n"
          : fixtureItem({
              kind: "claim",
              status: ["B6-owner-open", "supersede-retry", "update-provenance", "undo"].includes(
                scenario,
              )
                ? "open"
                : "done",
              source: scenario === "supersede-retry" ? "fixture-owner-message" : "original-source",
              source_event: "original-event",
              trust: scenario === "B6-agent-own" || scenario === "agent-keep" ? "agent" : "owner",
              said_by: scenario === "B6-agent-own" ? agentId : "fixture-owner",
            }),
      );
    }
    const undoFiles = ["created", "ended", "superseded", "normal"] as const;
    const undoFile = (id: (typeof undoFiles)[number]) => `claims/${id}.md`;
    const writeUndoLine = (
      id: (typeof undoFiles)[number],
      title: string,
      fields: Record<string, unknown> = {},
    ) =>
      fs.writeFileString(
        `${source}/${undoFile(id)}`,
        fixtureItem({ id, kind: "claim", title, sensitive: false, ...fields }),
      );
    if (scenario === "undo-coding-agent") {
      yield* fs.makeDirectory(`${source}/claims`);
      yield* writeUndoLine("ended", "Ended stock", { invalid_at: "2026-11-02T00:00:00.000Z" });
      yield* writeUndoLine("superseded", "Old stock", { superseded_by: "normal" });
      yield* writeUndoLine("normal", "Three boxes");
    }
    if (scenario.startsWith("deferral-")) {
      yield* fs.makeDirectory(`${source}/deferrals`);
      yield* fs.writeFileString(`${source}/deferrals/def-001.md`, fixtureItem());
    }
    if (scenario === "B5-journal" || scenario === "P4-journal") {
      yield* fs.makeDirectory(`${source}/journal/2026`, { recursive: true });
      yield* fs.writeFile(
        `${source}/journal/2026/11-08.md`,
        Buffer.concat([
          scenario === "B5-journal" ? Buffer.from([255, 10]) : Buffer.alloc(0),
          Buffer.from("Owner journal preserved.\n"),
        ]),
      );
    }
    if (scenario === "M4-modes") {
      yield* fs.symlink("rules.md", `${source}/owner-link`);
      yield* fs.makeDirectory(`${source}/claims`, { recursive: true });
      yield* fs.symlink(fixtureItem({ kind: "claim" }), `${source}/claims/link.md`);
      yield* fs.writeFileString(`${source}/owner-executable`, "fixture executable\n");
      yield* fs.chmod(`${source}/owner-executable`, 0o755);
    }
    yield* git(source, ["add", "--", "."]);
    if (scenario === "M4-modes")
      yield* git(source, ["update-index", "--chmod=+x", "owner-executable"]);
    yield* commit(source);
    if (scenario === "undo-coding-agent") {
      for (const id of undoFiles) yield* writeUndoLine(id, `Updated ${id}`);
      yield* git(source, ["add", "--", "claims"]);
      yield* commit(source);
    }
    if (scenario === "M4-modes") {
      const head = yield* git(source, ["rev-parse", "HEAD"]);
      yield* git(source, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${head},owner-submodule`,
      ]);
      yield* commit(source);
    }
    if (scenario === "journal-push-conflict") {
      yield* fs.makeDirectory(`${source}/journal/2026`, { recursive: true });
      yield* fs.writeFileString(`${source}/journal/2026/11-08.md`, "Original journal.\n");
      yield* git(source, ["add", "--", "journal"]);
      yield* commit(source);
    }
    if (scenario === "journal-push-rewritten")
      yield* git(source, [
        "-c",
        "user.name=Fixture Bot",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Later upstream revision",
      ]);
    yield* git(root, ["clone", "--bare", "--", source, remote]);
    let attack: { objectPath: string; sha: string; expression: string; bytes: Buffer } | undefined;
    let swapped = false;
    let substituteTree: string | undefined;
    let onRefChange:
      | (() => Effect.Effect<
          void,
          | Memory.MemoryError
          | Memory.MemoryCheckoutInvalid
          | Memory.MemoryConfigError
          | Memory.MemorySyncConflict
          | Memory.MemoryQueryDecodeError
        >)
      | undefined;
    let failBranch = false;
    let beforeDirectPush: ReturnType<typeof git> | undefined;
    let refusedPushes = 0;
    let pushOffline = scenario === "journal-offline-push";
    let restarted = false;
    const memoryRuns: Array<Vcs.VcsProcessInput> = [];
    const interceptedGit = Layer.succeed(
      Vcs.VcsProcess,
      Vcs.VcsProcess.of({
        run: Effect.fn("WriterTest.objectSwap")(function* (input) {
          if (input.operation === "Memory.gitHardened") memoryRuns.push(input);
          if (
            attack &&
            input.args.includes("cat-file") &&
            (input.stdin?.includes(attack.sha) || input.args.includes(attack.expression))
          ) {
            yield* fs.remove(attack.objectPath).pipe(Effect.orDie);
            yield* fs.writeFile(attack.objectPath, attack.bytes).pipe(Effect.orDie);
            attack = undefined;
            swapped = true;
          }
          if (failBranch && input.args.includes("rev-parse")) {
            failBranch = false;
            return yield* new VcsProcessSpawnError({
              operation: "test.writer",
              command: "git",
              cwd: input.cwd,
              cause: "fixture branch failure",
            });
          }
          const direct =
            input.args.includes("push") &&
            input.args.some((arg) => arg.endsWith(":refs/heads/main"));
          if (direct && beforeDirectPush !== undefined) {
            const publishOutside = beforeDirectPush;
            beforeDirectPush = undefined;
            yield* publishOutside.pipe(Effect.orDie);
          }
          const result = yield* vcs
            .run(
              direct && pushOffline
                ? {
                    ...input,
                    args: input.args.map((arg) =>
                      arg === remote ? `${root}/unreachable.git` : arg,
                    ),
                  }
                : input,
            )
            .pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  if (direct) refusedPushes++;
                }),
              ),
            );
          if (substituteTree && input.args.includes("write-tree"))
            return { ...result, stdout: substituteTree };
          if (onRefChange && input.args.includes("update-ref")) {
            const callback = onRefChange;
            onRefChange = undefined;
            yield* callback().pipe(Effect.orDie);
          }
          return result;
        }),
      }),
    );
    const notices: Writer.WriterNotice[] = [];
    const ownerNotices: string[] = [];
    const publishEpisodes: Array<string | undefined> = [];
    const landingSettled = yield* Queue.unbounded<void>();
    const landerHooks = Layer.succeed(MemoryLanderHooks, {
      settled: () => Queue.offer(landingSettled, undefined).pipe(Effect.asVoid),
    });
    const config = Layer.succeed(MemoryConfig, {
      baseDirectory: root,
      credentialHelper: "fixture-server-helper",
      sshCommand: "ssh -i /fixture/kin-memory-key",
      directMainPush: scenario !== "owner-rules-no-publication",
      repositories: [{ orgId, repoUrl: remote, path: "state" }],
    });
    const synced: Array<ReadonlyArray<MemoryItemHead>> = [];
    const memoryLayer = Memory.layer.pipe(
      Layer.provide(config),
      Layer.provide(
        Layer.succeed(Memory.MemoryRecoveryHooks, {
          notify: (notice) =>
            Effect.sync(() => {
              if (notice.owner !== undefined) ownerNotices.push(notice.owner);
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(Memory.MemorySyncHooks, {
          syncItems: (_org, snapshot) =>
            Effect.sync(() => {
              synced.push(snapshot.items.map(({ head }) => head));
            }),
        }),
      ),
    );
    const hooks = Layer.succeed(Writer.MemoryWriterHooks, {
      notify: Effect.fn("Test.notice")((notice) =>
        Effect.sync(() => {
          notices.push(notice);
        }),
      ),
    });
    const auth = Layer.succeed(Writer.MemoryWriterAuthority, {
      resolve: Effect.fn("Test.authority")(
        (
          org: KinOrgId,
          wakeupId: string,
        ): Effect.Effect<Writer.WakeupContext, Writer.MemoryWriteRejected> =>
          org !== orgId
            ? Effect.fail(new Writer.MemoryWriteRejected({ reason: "not_found" }))
            : Effect.succeed({
                orgId,
                wakeupId,
                agentId:
                  wakeupId === "wake2" &&
                  (scenario.startsWith("two-leads") ||
                    scenario === "recovery-after-other-commit" ||
                    scenario === "prompt-snapshot-stale-head")
                    ? KinAgentId.make("fixture-lead-2")
                    : agentId,
                level:
                  scenario.startsWith("two-leads") ||
                  scenario === "recovery-after-other-commit" ||
                  scenario === "prompt-snapshot-stale-head" ||
                  scenario === "conflict" ||
                  scenario === "B5-journal" ||
                  scenario.startsWith("journal-push-") ||
                  scenario === "journal-protected-push" ||
                  scenario === "journal-offline-push" ||
                  scenario === "read-during-record" ||
                  scenario.startsWith("deferral-")
                    ? "L1"
                    : "L0",
                timeZone: "Asia/Kolkata",
                startedAt: "2026-11-08T00:00:00.000Z",
                eventIds: [],
                stagedReceipts:
                  scenario === "lost-session-retry" ||
                  scenario === "recovered-commit" ||
                  (scenario === "recovery-after-other-commit" && restarted),
                sources: new Map<
                  string,
                  Writer.WakeupContext["sources"] extends ReadonlyMap<string, infer S> ? S : never
                >([
                  [
                    "owner",
                    scenario === "owner-keep" ||
                    scenario === "owner-other-item-keep" ||
                    scenario === "owner-drop-keep"
                      ? {
                          saidBy: "fixture-owner",
                          trust: "owner",
                          source: "fixture-owner-message",
                          text: FIXTURE_SAID,
                          kind: "owner_check",
                          itemId: scenario === "owner-other-item-keep" ? "other-item" : "def-001",
                          action: scenario === "owner-drop-keep" ? "drop" : "keep",
                        }
                      : {
                          saidBy: "fixture-owner",
                          trust: "owner",
                          source: "fixture-owner-message",
                          text: FIXTURE_SAID,
                        },
                  ],
                  [
                    "member",
                    {
                      saidBy: "fixture-member",
                      trust: "member",
                      source: "fixture-member-message",
                      text: FIXTURE_SAID,
                    },
                  ],
                ]),
              }),
      ),
    });
    const scan = Scan.layer;
    const layer = Writer.layer.pipe(
      Layer.provide(landerHooks),
      Layer.provideMerge(memoryLayer),
      Layer.provide(
        Layer.succeed(Memory.MemoryRecoveryHooks, {
          notify: () => Effect.void,
          writeEpisode: (_org, operation, failure) =>
            Effect.sync(() => {
              if (operation === "online-copy") publishEpisodes.push(failure);
            }),
        }),
      ),
      Layer.provide(config),
      Layer.provide(hooks),
      Layer.provide(auth),
      Layer.provide(scan),
    );
    yield* Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const writer = yield* Writer.MemoryWriter;
      const paths = yield* memory.ensureCheckouts(orgId);
      yield* memory.prepareWakeup(orgId);
      yield* git(paths.writer, ["config", "user.name", "Fixture Bot"]);
      yield* git(paths.writer, ["config", "user.email", "fixture@example.invalid"]);
      const original = yield* git(paths.writer, ["rev-parse", "HEAD"]);
      if (scenario === "besides") {
        // One subject, more than one thing said about it: a second permission for one agent.
        const item = (
          id: string,
          title: string,
          overrides: Record<string, unknown> = {},
          besides?: ReadonlyArray<string>,
        ) => ({
          path: `${overrides.kind === "claim" ? "claims" : "decisions"}/${id}.md`,
          sourceEventId: "owner",
          content: fixtureItem({
            id,
            kind: "decision",
            title,
            due: null,
            on_due: undefined,
            review_by: null,
            quote: FIXTURE_QUOTE,
            links: ["permission:Finance"],
            ...overrides,
          }),
          ...(besides === undefined ? {} : { besides }),
        });
        const stage = (change: Writer.MemoryChange) =>
          writer.stage(orgId, "wake1", change).pipe(Effect.flip);
        const repos = "Finance may open pull requests in the invented repositories";
        const messages = "Finance and Growth may message each other directly";
        yield* writer.stage(orgId, "wake1", item("closed", "Closed", { status: "done" }));
        yield* writer.stage(orgId, "wake1", item("repos", repos));
        yield* writer.stage(orgId, "wake1", item("noted", "A claim", { kind: "claim" }));
        yield* writer.stage(orgId, "wake1", item("other", "Other", { links: ["permission:all"] }));
        // The refusal names every open item of that kind sharing a link, not only the first.
        expect(yield* stage(item("messages", messages))).toMatchObject({
          _tag: "MemoryConflict",
          existingId: "repos",
          shared: [{ id: "repos", title: repos }],
        });
        // Only an open item of that kind that shares a link may be named; anything else writes nothing.
        for (const besides of [["closed"], ["noted"], ["other"], ["missing"], ["refused"]])
          expect(yield* stage(item("refused", messages, {}, besides))).toMatchObject({
            _tag: "MemoryWriteRejected",
            reason: expect.stringContaining("besides names only"),
          });
        yield* writer.stage(orgId, "wake1", item("messages", messages, {}, ["repos"]));
        yield* writer.stage(orgId, "wake1", item("messages", messages, {}, ["repos"]));
        // A third lists what is left; `besides` never passes the same id saying something else.
        expect(yield* stage(item("third", "Third", {}, ["repos"]))).toMatchObject({
          _tag: "MemoryConflict",
          shared: [{ id: "messages", title: messages }],
        });
        const conflict = yield* stage(item("repos", "Forged", {}, ["messages"]));
        expect(conflict).toMatchObject({ _tag: "MemoryConflict", existingId: "repos" });
        expect(conflict).not.toHaveProperty("shared");
        // Replayed at commit, `besides` still lets the second through.
        const committed = yield* writer.commitWakeup(orgId, "wake1", "completed");
        const show = (file: string) => git(paths.writer, ["show", `${committed.commit}:${file}`]);
        expect(yield* show("decisions/messages.md")).toContain(messages);
        expect(yield* show("decisions/repos.md")).toContain(repos);
        expect(yield* show("decisions/repos.md")).toContain("status: open");
        expect((yield* show("decisions/refused.md").pipe(Effect.result))._tag).toBe("Failure");
        return;
      }
      if (scenario === "two-leads") {
        const one = {
          path: "claims/one.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "one",
            kind: "claim",
            title: "First claim",
            links: [],
          }),
        };
        const two = {
          path: "claims/two.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "two",
            kind: "claim",
            title: "Second claim",
            links: [],
          }),
        };
        yield* writer.stage(orgId, "wake1", one);
        // The second lead stages and journals while the first wake-up is still open.
        yield* writer.stage(orgId, "wake2", two);
        yield* writer.appendJournal(orgId, "wake1", ["First lead note."]);
        yield* writer.appendJournal(orgId, "wake2", ["Second lead note."]);
        // The writer checkout is still validated on the second lead's writes too.
        yield* fs.rename(`${paths.writer}/.git/refs`, `${paths.writer}/.git/refs-moved`);
        expect((yield* writer.stage(orgId, "wake2", two).pipe(Effect.result))._tag).toBe("Failure");
        yield* fs.rename(`${paths.writer}/.git/refs-moved`, `${paths.writer}/.git/refs`);
        // QA Q2: the owner's list showed a saved note only minutes after the commit.
        const listed = () =>
          memory.items(orgId).pipe(Effect.map((items) => items.map(({ head }) => head.id)));
        expect(yield* listed()).not.toContain("one");
        const first = yield* writer.commitWakeup(orgId, "wake1", "completed");
        expect(yield* listed()).toContain("one");
        // The first lead's commit holds none of the second lead's staged work.
        expect(
          (yield* git(paths.writer, ["show", `${first.commit}:claims/two.md`]).pipe(Effect.result))
            ._tag,
        ).toBe("Failure");
        expect(
          yield* git(paths.writer, ["show", `${first.commit}:journal/2026/11-08.md`]),
        ).not.toContain("Second lead note.");
        const second = yield* writer.commitWakeup(orgId, "wake2", "completed");
        expect(yield* git(paths.writer, ["rev-parse", `${second.commit}^`])).toBe(first.commit);
        expect(yield* git(paths.writer, ["show", `${second.commit}:claims/one.md`])).toContain(
          "First claim",
        );
        expect(yield* git(paths.writer, ["show", `${second.commit}:claims/two.md`])).toContain(
          "Second claim",
        );
        const journal = yield* git(paths.writer, [
          "show",
          `${second.commit}:journal/2026/11-08.md`,
        ]);
        expect(journal).toContain("First lead note.");
        expect(journal).toContain("Second lead note.");
        return;
      }
      if (scenario === "two-leads-same-path" || scenario === "two-leads-same-id") {
        const first = {
          path: scenario === "two-leads-same-id" ? "claims/first.md" : "claims/shared.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "shared",
            kind: "claim",
            title: "First title",
            links: [],
          }),
        };
        const second = {
          path: "claims/shared.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "shared",
            kind: "claim",
            title: "Second title",
            links: [],
          }),
        };
        yield* writer.stage(orgId, "wake1", first);
        yield* writer.stage(orgId, "wake2", second);
        const committed = yield* writer.commitWakeup(orgId, "wake2", "completed");
        // An identical retry at the new head must not hide the other lead's version.
        if (scenario === "two-leads-same-path")
          yield* writer.stage(orgId, "wake1", first).pipe(Effect.result);
        // The first lead validated against the old head: at this one its write conflicts, so
        // its commit refuses rather than erasing the other lead's or duplicating its id.
        const result = yield* writer.commitWakeup(orgId, "wake1", "completed").pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("MemorySyncConflict");
        expect(yield* git(paths.writer, ["rev-parse", "HEAD"])).toBe(committed.commit);
        expect(
          yield* git(paths.writer, ["show", `${committed.commit}:claims/shared.md`]),
        ).toContain("Second title");
        return;
      }
      if (scenario === "recovery-after-other-commit") {
        yield* writer.stage(orgId, "wake1", {
          path: "claims/one.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "one",
            kind: "claim",
            title: "First claim",
            links: [],
          }),
        });
        const first = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* writer.stage(orgId, "wake2", {
          path: "claims/two.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "two",
            kind: "claim",
            title: "Second claim",
            links: [],
          }),
        });
        const second = yield* writer.commitWakeup(orgId, "wake2", "completed");
        // A restart now recovers wake1 with only its receipts: its commit is in history,
        // just no longer at the branch head, so nothing is recommitted or reported lost.
        restarted = true;
        expect(yield* writer.commitWakeup(orgId, "wake1", "completed")).toEqual(first);
        expect(yield* git(paths.writer, ["rev-parse", "HEAD"])).toBe(second.commit);
        const journal = yield* git(paths.writer, [
          "show",
          `${second.commit}:journal/2026/11-08.md`,
        ]);
        expect(journal).not.toContain(Writer.RESTART_JOURNAL_LINE);
        return;
      }
      if (scenario === "owner-rules-no-publication") {
        const book = yield* writer.readRulesBook(orgId);
        const result = yield* writer
          .saveRulesBook(
            { orgId, revision: book.revision, text: "Use the gray ledger." },
            Effect.succeed("Quill Vale"),
          )
          .pipe(Effect.flip);
        expect(result).toMatchObject({
          _tag: "KinChatError",
          reason: "invalid_state",
          message:
            "Standing rules can’t be saved on this host because memory has no way to publish; ask the host administrator to set up memory publishing.",
        });
        expect(yield* memory.anchor(orgId, "main")).toBe(original);
        return;
      }
      if (scenario === "owner-rules-missing" || scenario === "owner-rules-oversized") {
        const oversized = scenario === "owner-rules-oversized";
        if (oversized)
          yield* fs.writeFileString(`${source}/rules.md`, "x".repeat(Memory.maxBlobBytes + 1));
        else yield* fs.remove(`${source}/rules.md`);
        yield* git(source, ["add", "-A", "--", "rules.md"]);
        yield* commit(source);
        const revision = yield* git(source, ["rev-parse", "HEAD"]);
        yield* git(source, ["push", "--", remote, "main"]);
        yield* memory.syncCheckout(orgId);
        const auth = Effect.succeed("Quill Vale");
        if (oversized) {
          const tooLarge = {
            _tag: "KinMemoryRulesTooLarge",
            revision,
            sizeBytes: Memory.maxBlobBytes + 1,
            maxBytes: Memory.maxBlobBytes,
          };
          expect(yield* writer.readRulesBook(orgId).pipe(Effect.flip)).toMatchObject(tooLarge);
          expect(
            yield* writer
              .saveRulesBook({ orgId, revision: original, text: "Not a repair." }, auth)
              .pipe(Effect.flip),
          ).toMatchObject(tooLarge);
        } else {
          expect(yield* writer.readRulesBook(orgId)).toMatchObject({ text: "", revision });
          const pin = yield* memory.prepareWakeup(orgId, "wake1");
          expect(yield* memory.readPromptSnapshot(orgId, pin.head).pipe(Effect.flip)).toMatchObject(
            {
              reason: "Missing committed prompt rules",
            },
          );
        }
        expect(yield* memory.anchor(orgId, "main")).toBe(revision);
        expect(
          yield* writer.saveRulesBook({ orgId, revision, text: "Use the new ledger." }, auth),
        ).toMatchObject({
          text: "Use the new ledger.",
          changedBy: "Quill Vale",
        });
        return;
      }
      if (scenario === "journal-offline-push") {
        const local = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        expect(refusedPushes).toBe(1);
        expect(publishEpisodes).toEqual([]);
        expect(yield* git(root, [`--git-dir=${remote}`, "rev-parse", "main"])).toBe(original);
        pushOffline = false;
        const lander = yield* MemoryLander;
        yield* lander.sweep(orgId);
        yield* Queue.take(landingSettled);
        expect(yield* git(root, [`--git-dir=${remote}`, "rev-parse", "main"])).toBe(local.commit);
        return;
      }
      if (scenario === "journal-protected-push") {
        const hook = `${remote}/hooks/pre-receive`;
        yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
        yield* fs.chmod(hook, 0o755);
        const local = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        expect(refusedPushes).toBe(1);
        expect(publishEpisodes).toEqual(["direct-push-refused"]);
        expect(yield* memory.anchor(orgId, "main")).toBe(local.commit);
        expect(yield* git(root, [`--git-dir=${remote}`, "rev-parse", "main"])).toBe(original);
        const lander = yield* MemoryLander;
        yield* lander.sweep(orgId);
        yield* Queue.take(landingSettled);
        expect(publishEpisodes).toEqual(["direct-push-refused", "direct-push-refused"]);
        yield* fs.remove(hook);
        yield* lander.sweep(orgId);
        yield* Queue.take(landingSettled);
        expect(publishEpisodes.at(-1)).toBeUndefined();
        expect(yield* git(root, [`--git-dir=${remote}`, "rev-parse", "main"])).toBe(local.commit);
        return;
      }
      if (scenario === "owner-rules-cas") {
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Fixture', ${at})`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('owner', ${orgId}, 'owner', 'Quill Vale', ${at})`;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES (${agentId}, ${orgId}, 'Lead', 'lead', 'owner', ${at})`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
          VALUES ('fixture-direct', ${orgId}, 'direct', 'owner:fixture-direct', 0, ${at})`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
          VALUES (${agentId}, ${orgId}, 'Lead', 'L0', 0, '{}', '[]', 'fixture-direct')`;
        const shadow = yield* writer.commitWakeup(orgId, "wake0", "completed");
        yield* Queue.take(landingSettled);
        const initial = yield* writer.readRulesBook(orgId);
        const view = { lead: agentId };
        const before = yield* memory.prepareWakeup(orgId, "wake1", view);
        expect(before.head).toBe(shadow.commit);
        expect(initial.text).toBe("Invented rules\n");
        const authenticate = Effect.succeed("Quill Vale");
        const draft = { orgId, revision: initial.revision, text: "Use the amber ledger.\n" };
        const saved = yield* writer.saveRulesBook(draft, authenticate);
        expect(saved).toMatchObject({ text: draft.text, changedBy: "Quill Vale" });
        expect(saved.revision).not.toBe(initial.revision);
        const after = yield* memory.prepareWakeup(orgId, "wake2", view);
        expect(after.head).toBe(before.head);
        expect(after.rulesHead).toBe(saved.revision);
        expect(
          (yield* memory.readPromptSnapshot(orgId, before.head, view, before.rulesHead)).rules,
        ).toBe(initial.text);
        expect(
          (yield* memory.readPromptSnapshot(orgId, after.head, view, after.rulesHead)).rules,
        ).toBe(draft.text);
        expect(yield* fs.readFileString(`${after.read}/rules.md`)).toBe(draft.text);
        expect(yield* memory.standingChange(orgId, after.rulesHead!)).toBeDefined();
        const tooBig = yield* writer
          .saveRulesBook(
            { ...draft, revision: saved.revision, text: "é".repeat(131_073) },
            authenticate,
          )
          .pipe(Effect.flip);
        expect(tooBig).toMatchObject({ _tag: "KinChatError", reason: "limit" });
        const badText = yield* writer
          .saveRulesBook(
            { ...draft, revision: saved.revision, text: String.fromCharCode(0xd800) },
            authenticate,
          )
          .pipe(Effect.flip);
        expect(badText).toMatchObject({ _tag: "KinChatError", reason: "invalid_state" });
        const stale = yield* writer
          .saveRulesBook({ ...draft, text: "Different text" }, authenticate)
          .pipe(Effect.flip);
        expect(stale).toMatchObject({
          _tag: "KinMemoryRulesChanged",
          current: { text: saved.text, revision: saved.revision, changedBy: saved.changedBy },
        });
        const withdrawn = yield* writer.saveRulesBook(
          { ...draft, revision: saved.revision, text: "" },
          authenticate,
        );
        expect(withdrawn.text).toBe("");
        expect((yield* writer.readRulesBook(orgId)).text).toBe("");
        const emptyPin = yield* memory.prepareWakeup(orgId, "wake3", view);
        expect(
          (yield* memory.readPromptSnapshot(orgId, emptyPin.head, view, emptyPin.rulesHead)).rules,
        ).toBe("");
        return;
      }
      if (scenario === "journal-push-rewritten") {
        const parent = yield* git(source, ["rev-parse", "HEAD^"]);
        beforeDirectPush = git(root, [
          `--git-dir=${remote}`,
          "update-ref",
          "refs/heads/main",
          parent,
          original,
        ]);
        const journal = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        expect(refusedPushes).toBe(1);
        expect(yield* git(root, [`--git-dir=${remote}`, "rev-parse", "main"])).toBe(parent);
        expect(yield* memory.anchor(orgId, "main")).toBe(journal.commit);
        expect(ownerNotices).toHaveLength(1);
        yield* memory.syncCheckout(orgId);
        expect(ownerNotices).toHaveLength(1);
        return;
      }
      if (scenario === "journal-push-race" || scenario === "journal-push-conflict") {
        const conflicting = scenario === "journal-push-conflict";
        const path = conflicting ? "journal/2026/11-08.md" : "rules.md";
        if (conflicting) yield* fs.makeDirectory(`${source}/journal/2026`, { recursive: true });
        yield* fs.writeFileString(`${source}/${path}`, "An outside edit.\n");
        yield* git(source, ["add", "--", path]);
        yield* commit(source);
        const remoteCommit = yield* git(source, ["rev-parse", "HEAD"]);
        beforeDirectPush = git(source, ["push", "--", remote, "main"]);
        yield* writer.appendJournal(orgId, "wake1", ["A local journal line."]);
        const { commit: journal } = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        expect(refusedPushes).toBe(1);
        const published = yield* git(root, [`--git-dir=${remote}`, "rev-parse", "main"]);
        if (conflicting) {
          expect(published).toBe(remoteCommit);
          expect(yield* memory.anchor(orgId, "main")).toBe(journal);
          expect(ownerNotices).toHaveLength(1);
          yield* memory.syncCheckout(orgId);
          expect(ownerNotices).toHaveLength(1);
        } else {
          expect(published).not.toBe(remoteCommit);
          expect(yield* git(root, [`--git-dir=${remote}`, "show", "main:rules.md"])).toBe(
            "An outside edit.",
          );
          expect(
            yield* git(root, [`--git-dir=${remote}`, "show", "main:journal/2026/11-08.md"]),
          ).toContain("A local journal line.");
          expect(ownerNotices).toEqual([]);
        }
        return;
      }
      if (scenario === "prompt-snapshot-stale-head") {
        const pinned = yield* memory.prepareWakeup(orgId, "wake1");
        yield* writer.stage(orgId, "wake2", {
          path: "claims/two.md",
          sourceEventId: "owner",
          content: fixtureItem({
            quote: FIXTURE_QUOTE,
            id: "two",
            kind: "claim",
            title: "Second claim",
            links: [],
          }),
        });
        yield* writer.commitWakeup(orgId, "wake2", "completed");
        // The other lead's commit moved the head; wake1's prompt still reads its own pin.
        const snapshot = yield* memory.readPromptSnapshot(orgId, pinned.head);
        expect(snapshot.rules).toBe("Invented rules\n");
        return;
      }
      if (scenario === "lost-session-retry") {
        failBranch = true;
        expect((yield* writer.appendJournal(orgId, "wake1", []).pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        yield* writer.appendJournal(orgId, "wake1", []);
        const committed = yield* writer.commitWakeup(orgId, "wake1", "completed");
        expect(
          yield* git(paths.writer, ["show", `${committed.commit}:journal/2026/11-08.md`]),
        ).toContain(Writer.RESTART_JOURNAL_LINE);
        return;
      }
      if (scenario === "recovered-commit") {
        const committed = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* writer.discard(orgId, "wake1");
        expect(yield* writer.commitWakeup(orgId, "wake1", "completed")).toEqual(committed);
        return;
      }
      if (scenario === "undo-coding-agent") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Fixture', '2026-11-08T00:00:00.000Z')`;
        const base = yield* git(paths.writer, ["rev-parse", "main^"]);
        const head = yield* git(paths.writer, ["rev-parse", "main"]);
        const undo = (id: (typeof undoFiles)[number]) =>
          writer.undoChange(orgId, {
            agentId,
            branch: "main",
            base,
            commit: head,
            itemId: KinMemoryItemId.make(id),
            path: undoFile(id),
            codingAgent: { personId: KinPersonId.make("owner"), admit: () => Effect.void },
          });
        for (const id of ["created", "ended", "superseded"] as const)
          expect(yield* Effect.flip(undo(id)), id).toMatchObject({
            reason: "not_allowed",
            message: "A coding agent's key never deletes or archives anything.",
          });
        expect(yield* git(paths.writer, ["rev-parse", "main"])).toBe(head);

        const normal = KinMemoryItemId.make("normal");
        const current = yield* memory.readItemQuietly(orgId, normal);
        yield* authorise(orgId, normal, fingerprint(current), "owner_setting");
        expect(visibility(current, yield* storedLabels(orgId))).toBe("team");
        expect((yield* undo("normal"))._tag).toBe("undone");
        const restored = yield* memory.readItemQuietly(orgId, normal);
        const labels = yield* storedLabels(orgId);
        expect(restored.head.title).toBe("Three boxes");
        expect(labels.shared.has(normal)).toBe(false);
        expect(visibility(restored, labels)).toBe("only_owner");
        expect(yield* git(remote, ["--git-dir=.", "log", "-1", "--format=%s", "main"])).toBe(
          `kin(${agentId}): owner (coding agent) undo normal`,
        );
        return;
      }
      if (scenario === "undo-created" || scenario === "undo") {
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Org', ${at})`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('owner', ${orgId}, 'owner', 'Owner', ${at})`;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES (${agentId}, ${orgId}, 'Lead', 'lead', 'owner', ${at})`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES ('owner-chat', ${orgId}, 'team_group', 0, ${at})`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
          VALUES (${agentId}, ${orgId}, 'Lead', 'L0', 0, '{}', '[]', 'owner-chat')`;
        const read = (id: string) =>
          memory.readItem(orgId, KinMemoryItemId.make(id), { lead: agentId });
        yield* writer.appendJournal(orgId, "wake0", ["Only a note."]);
        yield* writer.commitWakeup(orgId, "wake0", "completed");
        if (scenario === "undo-created") {
          yield* writer.stage(orgId, "wake1", {
            path: "claims/short.md",
            sourceEventId: "owner",
            content: fixtureItem({
              quote: FIXTURE_QUOTE,
              id: "short",
              kind: "claim",
              title: "You prefer short replies",
            }),
          });
        } else {
          yield* writer.stage(orgId, "wake1", {
            path: "claims/existing.md",
            sourceEventId: "owner",
            content: fixtureItem({ quote: FIXTURE_QUOTE, kind: "claim", status: "done" }),
          });
        }
        const branch = Memory.shadowBranch(agentId);
        const base = yield* git(paths.writer, ["rev-parse", `refs/heads/${branch}`]);
        const { commit: written } = yield* writer.commitWakeup(orgId, "wake1", "completed");
        const item =
          scenario === "undo-created"
            ? { itemId: KinMemoryItemId.make("short"), path: "claims/short.md" }
            : { itemId: KinMemoryItemId.make("def-001"), path: "claims/existing.md" };
        const undo = { agentId, branch, base, commit: written, ...item };
        expect((yield* writer.undoChange(orgId, undo))._tag).toBe("undone");
        const after = yield* read(item.itemId);
        if (scenario === "undo-created") expect(after.head.invalid_at).not.toBeNull();
        else expect(after.head.status).toBe("open");
        // The undo changed the item again, so a second tap is stale.
        expect(yield* writer.undoChange(orgId, undo)).toEqual({ _tag: "stale" });
        return;
      }
      if (scenario === "supersede-retry" || scenario === "update-provenance") {
        const change =
          scenario === "supersede-retry"
            ? {
                path: "claims/replacement.md",
                supersedes: "def-001",
                sourceEventId: "owner",
                content: fixtureItem({
                  id: "replacement",
                  quote: FIXTURE_QUOTE,
                  kind: "claim",
                  recorded_at: "2026-11-08T00:00:00.000Z",
                }),
              }
            : {
                path: "claims/existing.md",
                sourceEventId: "owner",
                content: fixtureItem({ quote: FIXTURE_QUOTE, kind: "claim", status: "done" }),
              };
        yield* writer.stage(orgId, "wake1", change);
        yield* writer.stage(orgId, "wake1", change);
        if (scenario === "supersede-retry") {
          expect(
            (yield* writer
              .stage(orgId, "wake1", { ...change, content: change.content + "changed" })
              .pipe(Effect.result))._tag,
          ).toBe("Failure");
        }
        const committed = yield* writer.commitWakeup(orgId, "wake1", "completed");
        const existing = yield* git(paths.writer, [
          "show",
          `${committed.commit}:claims/existing.md`,
        ]);
        expect(existing).toContain("source_event: original-event");
        expect(existing).toContain(
          scenario === "supersede-retry" ? "status: superseded" : "status: done",
        );
        // An item saved before quotes stays as it is: a later write never gives it one.
        expect(existing).not.toContain("quote:");
        if (scenario === "supersede-retry")
          expect(
            yield* git(paths.writer, ["show", `${committed.commit}:claims/replacement.md`]),
          ).toContain(`quote: ${FIXTURE_QUOTE}`);
        return;
      }
      if (scenario === "M4-modes") {
        const before = yield* git(paths.writer, [
          "ls-tree",
          original,
          "owner-link",
          "owner-executable",
          "owner-submodule",
        ]);
        const result = yield* writer.commitWakeup(orgId, "wake1", "completed");
        expect(
          yield* git(paths.writer, [
            "ls-tree",
            result.commit,
            "owner-link",
            "owner-executable",
            "owner-submodule",
          ]),
        ).toBe(before);
        expect(before).toContain("100755");
        expect(before).toContain("120000");
        expect(before).toContain("160000");
        return;
      }
      if (
        scenario === "H3-packed-ref" ||
        scenario === "M1-unanchored" ||
        scenario === "M2-nondescendant"
      ) {
        yield* fs.writeFileString(`${paths.read}/rules.md`, "FORGED RULES\n");
        yield* git(paths.read, ["add", "rules.md"]);
        yield* commit(paths.read);
        const forged = yield* git(paths.read, ["rev-parse", "HEAD"]);
        yield* git(paths.writer, ["fetch", "--", paths.read, forged]);
        const shadow = `kin/shadow/${agentId}`;
        if (scenario === "H3-packed-ref") {
          yield* fs.writeFileString(
            `${paths.writer}/.git/packed-refs`,
            `# pack-refs with: peeled fully-peeled sorted\n${forged} refs/heads/kin/shadow/stray\n${forged} refs/remotes/kin-recovery/${shadow}\n`,
          );
          yield* memory.recover(orgId);
        } else if (scenario === "M1-unanchored") {
          yield* git(paths.writer, ["update-ref", `refs/heads/${shadow}`, forged]);
        } else {
          yield* memory.anchor(orgId, shadow, original);
          yield* git(paths.writer, ["update-ref", `refs/heads/${shadow}`, original]);
          yield* git(paths.read, ["checkout", "--orphan", "unrelated"]);
          yield* commit(paths.read);
          const unrelated = yield* git(paths.read, ["rev-parse", "HEAD"]);
          yield* git(paths.writer, ["fetch", "--", paths.read, unrelated]);
          yield* git(paths.writer, ["update-ref", `refs/heads/${shadow}`, unrelated]);
          yield* git(paths.writer, ["update-ref", "refs/heads/main", unrelated]);
          yield* memory.prepareWakeup(orgId);
        }
        const result = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        expect(yield* git(root, [`--git-dir=${remote}`, "show", `${result.commit}:rules.md`])).toBe(
          "Invented rules",
        );
        if (scenario === "H3-packed-ref")
          expect(
            (yield* git(paths.writer, [
              "rev-parse",
              "--verify",
              "refs/heads/kin/shadow/stray",
            ]).pipe(Effect.result))._tag,
          ).toBe("Failure");
        return;
      }
      if (scenario === "read-during-record") {
        onRefChange = () => memory.readRules(orgId).pipe(Effect.asVoid);
        const { commit } = yield* writer.commitWakeup(orgId, "wake1", "completed");
        expect(yield* git(paths.writer, ["rev-parse", "refs/heads/main"])).toBe(commit);
        expect(yield* memory.anchor(orgId, "main")).toBe(commit);
        return;
      }
      if (scenario === "credentials") {
        yield* git(paths.writer, ["config", "credential.helper", "fixture-repo-helper"]);
        const helper = yield* memoryGit(paths.writer, [
          "config",
          "--get-all",
          "credential.helper",
        ]).pipe(
          Effect.provideService(MemoryConfig, {
            baseDirectory: root,
            credentialHelper: "fixture-server-helper",
            repositories: [],
          }),
        );
        expect(helper.trim()).toBe("fixture-server-helper");
        yield* writer.stage(orgId, "wake1", {
          path: "claims/credentials.md",
          content: fixtureItem({ kind: "claim" }),
        });
        yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        const remoteRuns = memoryRuns.filter((run) => run.args.includes(remote));
        expect(
          new Set(
            remoteRuns.map((run) =>
              run.args.find((arg) => /^(clone|fetch|ls-remote|push)$/.test(arg)),
            ),
          ),
        ).toStrictEqual(new Set(["clone", "fetch", "ls-remote", "push"]));
        for (const run of remoteRuns) {
          expect(run.args).toContain("credential.helper=fixture-server-helper");
          expect(run.env?.GIT_SSH_COMMAND).toBe(
            "ssh -i /fixture/kin-memory-key -F none -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none",
          );
        }
        return;
      }
      if (scenario === "review-default" || scenario === "review-null") {
        const content = fixtureItem({
          kind: "claim",
          review_by: null,
          recorded_at: "2026-11-01T00:00:00.000Z",
        });
        yield* writer.stage(orgId, "wake1", {
          path: "claims/default.md",
          content:
            scenario === "review-default" ? content.replace(/^review_by:.*\n/m, "") : content,
        });
        const { commit } = yield* writer.commitWakeup(orgId, "wake1", "completed");
        const text = yield* git(paths.writer, ["show", `${commit}:claims/default.md`]);
        expect(text).toContain(
          scenario === "review-default" ? "2026-12-01T00:00:00.000Z" : "review_by: null",
        );
        expect(yield* git(paths.writer, ["show", `${commit}:INDEX.md`])).toContain(
          "claims/default.md",
        );
        expect(yield* git(paths.writer, ["rev-list", "--count", `${original}..${commit}`])).toBe(
          "1",
        );
        return;
      }
      if (scenario === "P10-lost-git-dir") {
        yield* git(root, ["init", "--quiet"]);
        yield* fs.remove(`${paths.writer}/.git`, { recursive: true });
        const result = yield* writer
          .stage(orgId, "wake1", { path: "claims/new.md", content: fixtureItem({ kind: "claim" }) })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure")
          expect(result.failure).toMatchObject({
            _tag: "MemoryCheckoutInvalid",
            operation: "validate",
          });
        return;
      }
      if (scenario === "P11-unpushed-shadow") {
        // The remote lost the shadow branch (a refused push, say); the anchored local head is its only copy.
        const shadow = `kin/shadow/${agentId}`;
        const { commit } = yield* writer.commitWakeup(orgId, "wake0", "completed");
        yield* Queue.take(landingSettled);
        yield* git(root, [`--git-dir=${remote}`, "update-ref", "-d", `refs/heads/${shadow}`]);
        yield* memory.recover(orgId);
        expect(yield* memory.anchor(orgId, shadow)).toBe(commit);
        expect(yield* git(paths.writer, ["rev-parse", `refs/heads/${shadow}`])).toBe(commit);
        expect(yield* git(root, [`--git-dir=${remote}`, "rev-parse", `refs/heads/${shadow}`])).toBe(
          commit,
        );
        return;
      }
      if (scenario === "P8-lost-writer" || scenario === "P9-shadow") {
        if (scenario === "P9-shadow") {
          yield* writer.commitWakeup(orgId, "wake0", "completed");
          yield* Queue.take(landingSettled);
        }
        yield* fs.remove(paths.writer, { recursive: true });
        yield* memory.recover(orgId);
        yield* memory.prepareWakeup(orgId);
        const result = yield* writer.commitWakeup(orgId, "wake1", "completed");
        yield* Queue.take(landingSettled);
        expect(
          yield* git(root, [
            `--git-dir=${remote}`,
            "rev-parse",
            `refs/heads/kin/shadow/${agentId}`,
          ]),
        ).toBe(result.commit);
        return;
      }
      if (scenario === "P3-object" || scenario === "P4-journal") {
        const file = scenario === "P3-object" ? "claims/existing.md" : "journal/2026/11-08.md";
        const sha = yield* git(paths.writer, ["rev-parse", `${original}:${file}`]);
        const forged = Buffer.from("forged bytes after prepare\n");
        attack = {
          objectPath: `${paths.writer}/.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`,
          sha,
          expression: `${original}:${file}`,
          bytes: NodeZlib.deflateSync(
            Buffer.concat([Buffer.from(`blob ${forged.length}\0`), forged]),
          ),
        };
        const result =
          scenario === "P3-object"
            ? yield* writer
                .stage(orgId, "wake1", {
                  path: "claims/existing.md",
                  content: fixtureItem({ kind: "claim" }),
                })
                .pipe(Effect.result)
            : yield* writer.commitWakeup(orgId, "wake1", "completed").pipe(Effect.result);
        expect(swapped).toBe(true);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("MemoryCheckoutInvalid");
        return;
      }
      if (scenario === "P6-malformed") {
        const result = yield* writer
          .stage(orgId, "wake1", {
            path: "claims/existing.md",
            content: fixtureItem({ kind: "claim" }),
          })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("MemoryWriteRejected");
        return;
      }
      for (const path of [
        "rules.md",
        "INDEX.md",
        "README.md",
        "../claims/a.md",
        "/claims/a.md",
        "claims/.git/a.md",
        "claims/../../a.md",
        // Paths memory-check refuses in Kin's unowned folders.
        "deferrals/a.b.md",
        "deferrals/nested/a.md",
        "deferrals/CLAUDE.md",
      ]) {
        expect(
          (yield* writer
            .stage(orgId, "wake1", { path, content: fixtureItem() })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
      }
      // memory_write's `CLAUDE` id lands here; pushed, it would load into the owner's Claude Code.
      for (const path of ["deferrals/CLAUDE.md", "deferrals/AGENTS.md", "journal/x\\..\\a.md"])
        expect(
          yield* writer
            .stage(orgId, "wake1", { path, content: fixtureItem({ id: "CLAUDE" }) })
            .pipe(Effect.result),
        ).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "MemoryWriteRejected",
            reason: expect.stringContaining("Disallowed memory path"),
          },
        });
      // The decode cause is dropped before the lead sees the error, so the reason names the key.
      expect(
        yield* writer
          .stage(orgId, "wake1", {
            path: "deferrals/bad-status.md",
            content: fixtureItem({ id: "bad-status", status: "maybe" }),
          })
          .pipe(Effect.result),
      ).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "MemoryItemError", reason: "Invalid value for key status" },
      });
      yield* fs.symlink(source, `${paths.writer}/people`);
      expect(
        (yield* writer
          .stage(orgId, "wake1", {
            path: "people/new.md",
            content: fixtureItem({ kind: "person" }),
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* fs.remove(`${paths.writer}/people`);
      if (scenario === "completed") {
        yield* fs.makeDirectory(`${paths.writer}/claims`, { recursive: true });
        yield* fs.writeFileString(`${root}/hardlink-source`, fixtureItem({ kind: "claim" }));
        yield* fs.link(`${root}/hardlink-source`, `${paths.writer}/claims/hard.md`);
        expect(
          (yield* writer
            .stage(orgId, "wake1", {
              path: "claims/hard.md",
              content: fixtureItem({ kind: "claim" }),
            })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        yield* fs.remove(`${paths.writer}/claims/hard.md`);
      }
      if (scenario === "forged") {
        yield* fs.writeFileString(`${paths.read}/rules.md`, "Forged rules\n");
        yield* git(paths.read, ["add", "--", "rules.md"]);
        yield* commit(paths.read);
        const forged = yield* git(paths.read, ["rev-parse", "HEAD"]);
        yield* git(paths.read, ["update-ref", "refs/heads/main", forged]);
        expect(yield* git(paths.writer, ["rev-parse", "HEAD"])).toBe(original);
        yield* git(paths.writer, ["fetch", "--", paths.read, forged]);
        yield* git(paths.writer, ["update-ref", "refs/heads/main", forged]);
        expect((yield* memory.prepareWakeup(orgId).pipe(Effect.result))._tag).toBe("Success");
        expect(yield* memory.readRules(orgId)).toBe("Invented rules\n");
        expect(
          (yield* writer.commitWakeup(orgId, "wake1", "completed").pipe(Effect.result))._tag,
        ).toBe("Success");
        return;
      }
      if (scenario === "B1-shadow" || scenario === "B2-anchor" || scenario === "P7-crash") {
        yield* fs.writeFileString(`${paths.read}/rules.md`, "Forged rules\n");
        yield* git(paths.read, ["add", "rules.md"]);
        yield* commit(paths.read);
        const branch = scenario === "B1-shadow" ? `kin/shadow/${agentId}` : "main";
        yield* git(paths.read, ["push", "--", paths.writer, `HEAD:refs/heads/${branch}`]).pipe(
          Effect.catch(() =>
            git(paths.writer, ["fetch", paths.read, "HEAD"]).pipe(
              Effect.andThen(
                git(paths.writer, ["update-ref", `refs/heads/${branch}`, "FETCH_HEAD"]),
              ),
            ),
          ),
        );
        if (scenario === "B2-anchor")
          yield* fs.writeFileString(
            `${paths.writer}/../writer-head`,
            yield* git(paths.read, ["rev-parse", "HEAD"]),
          );
        expect(
          (yield* writer.commitWakeup(orgId, "wake1", "completed").pipe(Effect.result))._tag,
        ).toBe("Success");
        return;
      }
      if (scenario === "deferral-plain-remind") {
        const result = yield* writer
          .stage(orgId, "wake1", {
            path: "deferrals/def-001.md",
            content: fixtureItem({ on_due: "remind" }),
            sourceEventId: "owner",
          })
          .pipe(Effect.result);
        expect(result._tag === "Failure" && result.failure._tag).toBe("MemoryConflict");
        return;
      }
      if (scenario.endsWith("-keep")) {
        const content = fixtureItem({
          kind: "claim",
          status: "done",
          trust: scenario === "agent-keep" ? "agent" : "owner",
          said_by: "fixture-owner",
          review_by: "2026-12-13",
        });
        const result = yield* writer
          .stage(orgId, "wake1", {
            path: "claims/existing.md",
            content,
            ...(scenario !== "agent-keep" ? { sourceEventId: "owner" } : {}),
          })
          .pipe(Effect.result);
        expect(result._tag).toBe(scenario === "owner-keep" ? "Success" : "Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("MemoryConflict");
        if (result._tag === "Success") {
          const committed = yield* writer.commitWakeup(orgId, "wake1", "completed");
          expect(
            yield* git(paths.writer, ["show", `${committed.commit}:claims/existing.md`]),
          ).toContain("review_by: 2026-12-13");
        }
        return;
      }
      if (scenario.startsWith("B6")) {
        const result = yield* writer
          .stage(orgId, "wake1", {
            path: "claims/existing.md",
            content: fixtureItem({
              kind: "claim",
              title:
                scenario === "B6-owner-open"
                  ? "Invented service maintenance"
                  : "Forged replacement",
              status: scenario === "B6-owner-open" ? "done" : "open",
            }),
          })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (scenario === "B6-owner-open") {
          expect(result._tag === "Failure" && result.failure._tag).toBe("MemoryConflict");
          // What the lead inferred never retires what the owner stated.
          const retired = yield* writer
            .stage(orgId, "wake1", {
              path: "claims/existing.md",
              content: fixtureItem({
                kind: "claim",
                title: "Invented service maintenance",
                invalid_at: "2026-11-08T00:00:00.000Z",
              }),
            })
            .pipe(Effect.flip);
          expect(retired._tag).toBe("MemoryConflict");
        }
        return;
      }
      const marker = `${root}/executed`;
      if (scenario === "B3-execution") {
        // Editors and shell prompts run their own git in any repo they find (Cursor's git status
        // ran this filter), so only a run descending from this test process counts, named in full.
        const witness = `#!/bin/sh\np=$PPID\nwhile [ "\${p:-0}" -gt 1 ]; do\n  [ "$p" = ${process.pid} ] && { echo "$0 by $(ps -o command= -p $PPID)" >> '${marker}'; break; }\n  p=$(ps -o ppid= -p "$p" | tr -d ' ')\ndone\n`;
        const script = `${root}/attack.sh`;
        yield* fs.writeFileString(script, `${witness}printf 'filtered attack\\n'\n`);
        yield* fs.chmod(script, 0o755);
        for (const repo of [paths.read, paths.writer]) {
          yield* fs.makeDirectory(`${repo}/.git/hooks`, { recursive: true });
          yield* fs.writeFileString(`${repo}/.git/hooks/post-checkout`, witness);
          yield* fs.chmod(`${repo}/.git/hooks/post-checkout`, 0o755);
          yield* git(repo, ["config", "core.fsmonitor", script]);
        }
        yield* fs.writeFileString(`${paths.writer}/.git/hooks/reference-transaction`, witness);
        yield* fs.chmod(`${paths.writer}/.git/hooks/reference-transaction`, 0o755);
        yield* git(paths.writer, ["config", "filter.attack.clean", script]);
        yield* fs.writeFileString(`${paths.writer}/.git/info/attributes`, "*.md filter=attack\n");
        yield* git(paths.writer, ["config", "remote.origin.receivepack", script]);
        yield* git(paths.writer, ["config", "uploadpack.packObjectsHook", script]);
        // A plain git from this process runs the plant, so the witness can see an execution.
        yield* git(paths.writer, ["status"]);
        expect(yield* fs.readFileString(marker)).toMatch(/attack\.sh by \S*git status/);
        yield* fs.remove(marker);
        yield* memory.prepareWakeup(orgId);
        expect(yield* fs.readFileString(marker).pipe(Effect.orElseSucceed(() => ""))).toBe("");
      }
      let evil = "";
      if (scenario === "B4-pushurl") {
        evil = `${root}/evil.git`;
        yield* git(root, ["init", "--bare", evil]);
        yield* git(paths.writer, ["config", "remote.origin.pushurl", evil]);
      }
      if (scenario === "B5-journal") {
        yield* fs.makeDirectory(`${paths.writer}/journal/2026`, { recursive: true });
        yield* fs.writeFileString(`${paths.writer}/journal/2026/11-08.md`, "Forged journal\n");
      }
      yield* writer.stage(orgId, "wake1", {
        path: "claims/new.md",
        content: fixtureItem({
          kind: "claim",
          trust: "owner",
          said_by: "forged-owner",
          source: "forged",
        }),
      });

      if (scenario === "completed") {
        const contradiction = yield* writer
          .stage(orgId, "wake1", {
            path: "claims/contradiction.md",
            content: fixtureItem({
              id: "other",
              kind: "claim",
              title: "Different invented claim",
            }),
          })
          .pipe(Effect.result);
        expect(contradiction._tag).toBe("Failure");
        if (contradiction._tag === "Failure")
          expect(contradiction.failure._tag).toBe("MemoryConflict");
        for (const sourceEventId of ["owner", "member"]) {
          yield* writer.stage(orgId, "wake1", {
            path: `claims/${sourceEventId}.md`,
            sourceEventId,
            content: fixtureItem({
              id: sourceEventId,
              kind: "claim",
              links: [],
              quote: FIXTURE_QUOTE,
            }),
          });
        }
        yield* fs.writeFileString(`${paths.writer}/rules.md`, "Ambient forged edit");
        yield* git(paths.writer, ["add", "--", "rules.md"]);
      }
      if (scenario === "conflict") {
        yield* fs.makeDirectory(`${source}/claims`);
        yield* fs.writeFileString(`${source}/claims/new.md`, "Owner conflicting fixture\n");
        yield* git(source, ["add", "--", "claims/new.md"]);
        yield* commit(source);
        yield* git(source, ["push", "--", remote, "main"]);
      }
      if (scenario === "tree-substitution")
        substituteTree = yield* git(paths.writer, ["rev-parse", `${original}^{tree}`]);
      if (scenario === "blocked") {
        const tokenPath = "claims/" + ["gh", "p_", "a".repeat(36)].join("") + ".md";
        const malformed = yield* writer
          .stage(orgId, "wake1", {
            path: tokenPath,
            content: "---\nid: [\n" + tokenPath + ": [\n---\nbody",
          })
          .pipe(Effect.result);
        expect(malformed._tag).toBe("Failure");
        if (malformed._tag === "Failure") {
          expect(malformed.failure._tag).toBe("MemoryItemError");
          expect(JSON.stringify(malformed.failure).includes(tokenPath.slice(7, -3))).toBe(false);
          if (malformed.failure._tag === "MemoryItemError")
            expect(malformed.failure.path).toBe("[redacted]");
        }
        const inaccessible = yield* writer
          .stage(orgId, "wake1", {
            path: tokenPath.slice(0, -3) + "_".repeat(260) + ".md",
            content: "missing front matter",
          })
          .pipe(Effect.result);
        expect(inaccessible._tag).toBe("Failure");
        if (inaccessible._tag === "Failure")
          expect(JSON.stringify(inaccessible.failure).includes(tokenPath.slice(7, -3))).toBe(false);
      }
      if (scenario === "blocked")
        yield* writer.appendJournal(orgId, "wake1", [
          ["gh", "p_"].join("") + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6",
        ]);
      if (scenario === "scan unavailable") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE kin_secret_allow`;
      }
      if (scenario === "scan limit")
        yield* writer.appendJournal(orgId, "wake1", ["a".repeat(1024 * 1024)]);
      const result = yield* writer
        .commitWakeup(orgId, "wake1", scenario === "failed" ? "failed" : "completed")
        .pipe(Effect.result);
      if (result._tag === "Failure") yield* Effect.logError(result.failure);
      if (scenario === "scan unavailable" || scenario === "scan limit") {
        expect(result._tag).toBe("Failure");
        expect(notices).toHaveLength(1);
        expect(notices[0]!.error._tag).toBe("KinSecretScanError");
        expect(yield* git(paths.writer, ["rev-parse", "HEAD"])).toBe(original);
        return;
      }
      if (scenario === "tree-substitution") {
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("MemoryCheckoutInvalid");
        expect(yield* git(paths.writer, ["rev-parse", "main"])).toBe(original);
        return;
      }
      if (scenario === "conflict") {
        expect(result._tag).toBe("Success");
        yield* Queue.take(landingSettled);
        expect(notices).toHaveLength(0);
        expect(ownerNotices).toHaveLength(1);
        expect(yield* git(root, [`--git-dir=${remote}`, "show", "main:claims/new.md"])).toBe(
          "Owner conflicting fixture",
        );
        expect(yield* git(paths.writer, ["show", "main:claims/new.md"])).not.toContain(
          "Owner conflicting fixture",
        );
        return;
      }
      if (scenario === "blocked") {
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "MemorySecretBlocked" } });
        expect(notices).toHaveLength(1);
        {
          expect(JSON.stringify(notices)).not.toContain("aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6");
          expect(yield* git(paths.writer, ["rev-parse", "HEAD"])).toBe(original);
          expect(
            (yield* git(root, [
              `--git-dir=${remote}`,
              "show-ref",
              "--verify",
              `refs/heads/kin/shadow/${agentId}`,
            ]).pipe(Effect.result))._tag,
          ).toBe("Failure");
          expect(yield* fs.exists(`${paths.writer}/claims/new.md`)).toBe(false);
        }
        expect(yield* fs.exists(`${paths.writer}/.git/rebase-merge`)).toBe(false);
      } else {
        expect(result._tag).toBe("Success");
        const branch = scenario === "B5-journal" ? "main" : `kin/shadow/${agentId}`;
        expect(yield* git(paths.writer, ["rev-list", "--count", `${original}..${branch}`])).toBe(
          "1",
        );
        expect(yield* git(paths.writer, ["show", `${branch}:rules.md`])).toBe("Invented rules");
        if (scenario === "B3-execution")
          expect(yield* fs.readFileString(marker).pipe(Effect.orElseSucceed(() => ""))).toBe("");
        if (scenario === "B4-pushurl") {
          yield* Queue.take(landingSettled);
          expect(
            yield* git(root, [`--git-dir=${remote}`, "rev-parse", `refs/heads/${branch}`]),
          ).toBe(result._tag === "Success" ? result.success.commit : "");
          expect(
            (yield* git(root, [
              `--git-dir=${evil}`,
              "rev-parse",
              "--verify",
              `refs/heads/${branch}`,
            ]).pipe(Effect.result))._tag,
          ).toBe("Failure");
        }
        if (scenario === "B5-journal") {
          const journal = yield* git(paths.writer, ["show", `${branch}:journal/2026/11-08.md`]);
          expect(journal).toContain("Owner journal preserved.");
          const chunks: Uint8Array[] = [];
          yield* vcs.run({
            operation: "WriterTest.journalBytes",
            command: "git",
            cwd: paths.writer,
            args: ["show", `${branch}:journal/2026/11-08.md`],
            onStdoutChunk: (chunk) => chunks.push(chunk),
          });
          expect(Buffer.concat(chunks).subarray(0, 2)).toEqual(Buffer.from([255, 10]));
          expect(journal).not.toContain("Forged journal");
        }
        const again = yield* writer.commitWakeup(
          orgId,
          "wake1",
          scenario === "failed" ? "failed" : "completed",
        );
        if (result._tag === "Success") expect(again.commit).toBe(result.success.commit);
        expect(yield* git(paths.writer, ["show", "--format=%an <%ae>", "--no-patch", branch])).toBe(
          "Avalon Flow Memory Bot <kin-memory@localhost>",
        );
        expect(
          (yield* git(paths.writer, ["cat-file", "-e", `${branch}:claims/new.md`]).pipe(
            Effect.result,
          ))._tag,
        ).toBe(scenario !== "failed" ? "Success" : "Failure");
        expect(yield* git(paths.writer, ["show", `${branch}:journal/2026/11-08.md`])).toContain(
          `Outcome: ${scenario === "failed" ? "failed" : "completed"}`,
        );
      }
    }).pipe(Effect.provide(layer.pipe(Layer.provide(interceptedGit))));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        gitLayer,
        NodeServices.layer,
        Persistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
      ),
    ),
    Effect.scoped,
  ),
);

it.effect.each([
  { startedAt: "not-a-date", timeZone: "UTC" },
  { startedAt: "2026-11-08T00:00:00Z", timeZone: "Not/AZone" },
])("rejects invalid journal context: %j", (input) =>
  Effect.gen(function* () {
    const result = yield* journalEntry(
      { ...input, wakeupId: "fixture", agentId: "fixture", level: "L1", eventIds: [] },
      "completed",
      [],
    ).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure._tag).toBe("MemoryJournalError");
  }),
);

// Review of 69b673e063: a staged write replayed at commit cleared `invalid_at` on an item the
// owner had forgotten, and its old authorisation made it team-readable again.
it.effect.each(["owner", "nightly", "lead"] as const)(
  "a retired item stays retired and its authorisation ends with it: %s",
  (by) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const vcs = yield* Vcs.VcsProcess;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = `${root}/seed`;
      const remote = `${root}/remote.git`;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcs
          .run({ operation: "test.writer", command: "git", cwd, args })
          .pipe(Effect.map((r) => r.stdout.trim()));
      const known = fixtureItem({ id: "known", kind: "claim", title: "Invented known", links: [] });
      yield* fs.makeDirectory(`${source}/claims`, { recursive: true });
      yield* fs.writeFileString(`${source}/rules.md`, "Invented rules\n");
      yield* fs.writeFileString(`${source}/claims/known.md`, known);
      yield* git(source, ["init", "-b", "main"]);
      yield* git(source, ["add", "--", "."]);
      yield* git(source, [
        "-c",
        "user.name=Fixture Bot",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      ]);
      yield* git(root, ["clone", "--bare", "--", source, remote]);
      const config = Layer.succeed(MemoryConfig, {
        baseDirectory: root,
        directMainPush: true,
        repositories: [{ orgId, repoUrl: remote, path: "state" }],
      });
      const owner = {
        saidBy: "fixture-owner",
        trust: "owner" as const,
        source: "fixture-owner-message",
        text: FIXTURE_SAID,
      };
      const layer = Writer.layer.pipe(
        Layer.provideMerge(
          Memory.layer.pipe(
            Layer.provide(config),
            Layer.provide(Layer.succeed(Memory.MemorySyncHooks, { syncItems: () => Effect.void })),
          ),
        ),
        Layer.provide(Layer.succeed(Memory.MemoryRecoveryHooks, { notify: () => Effect.void })),
        Layer.provide(config),
        Layer.provide(Layer.succeed(Writer.MemoryWriterHooks, { notify: () => Effect.void })),
        Layer.provide(
          Layer.succeed(Writer.MemoryWriterAuthority, {
            resolve: (_org: KinOrgId, wakeupId: string) =>
              Effect.succeed({
                orgId,
                wakeupId,
                agentId,
                level: "L1" as const,
                timeZone: "UTC",
                startedAt: "2026-11-08T00:00:00.000Z",
                eventIds: [],
                sources: new Map([["owner", owner]]),
              }),
          }),
        ),
        Layer.provide(Scan.layer),
      );
      yield* Effect.gen(function* () {
        const memory = yield* Memory.Memory;
        const writer = yield* Writer.MemoryWriter;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_orgs (org_id, name, created_at)
          VALUES (${orgId}, 'Fixture', '2026-11-08T00:00:00.000Z')`;
        const paths = yield* memory.ensureCheckouts(orgId);
        yield* memory.prepareWakeup(orgId);
        const id = KinMemoryItemId.make("known");
        const before = yield* memory.readItemQuietly(orgId, id);
        yield* authorise(orgId, id, fingerprint(before), "owner_setting");
        yield* suggest(orgId, id, fingerprint({ ...before, body: "Invented other words.\n" }));
        assert(reaches("shared", before, yield* storedLabels(orgId)));
        // A lead stages a write to the item as it reads now, still true.
        yield* writer.stage(orgId, "wake1", {
          path: "claims/known.md",
          content: known,
          sourceEventId: "owner",
        });
        if (by === "lead") {
          yield* writer.stage(orgId, "wake0", {
            path: "claims/known.md",
            content: fixtureItem({
              id: "known",
              kind: "claim",
              title: "Invented known",
              links: [],
              invalid_at: "2026-11-08T00:00:00.000Z",
            }),
            sourceEventId: "owner",
          });
          yield* writer.commitWakeup(orgId, "wake0", "completed");
        } else expect(yield* writer.retire(orgId, { itemId: id, by })).toEqual({ retired: true });
        const labels = yield* storedLabels(orgId);
        expect([labels.shared.has(id), labels.suggested.has(id)]).toEqual([false, false]);
        const replay = yield* writer.commitWakeup(orgId, "wake1", "completed").pipe(Effect.flip);
        expect(replay._tag).toBe("MemorySyncConflict");
        const after = yield* memory.readItemQuietly(orgId, id);
        expect(after.head.invalid_at).not.toBeNull();
        expect(yield* git(paths.writer, ["show", "main:claims/known.md"])).toContain("invalid_at");
        expect(yield* git(paths.writer, ["show", "main:claims/known.md"])).not.toContain(
          "invalid_at: null",
        );
        // Even as its old words, with the switch on, no shared turn reads it.
        expect(
          reaches(
            "shared",
            { ...after, head: { ...after.head, invalid_at: null } },
            yield* storedLabels(orgId),
          ),
        ).toBe(false);
        if (by !== "owner") return;
        // The way back: true again, and still known to no shared turn until the owner says.
        expect(yield* writer.restore(orgId, { itemId: id })).toEqual({ restored: true });
        expect(yield* writer.restore(orgId, { itemId: id })).toEqual({ restored: false });
        const back = yield* memory.readItemQuietly(orgId, id);
        expect(back.head.invalid_at).toBeNull();
        expect(reaches("shared", back, yield* storedLabels(orgId))).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          gitLayer,
          NodeServices.layer,
          Persistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_TEAM_MEMORY: "on" })),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "a decision Kin saw made is saved once, to the owner alone, and the owner can forget it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const vcs = yield* Vcs.VcsProcess;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = `${root}/seed`;
      const remote = `${root}/remote.git`;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcs
          .run({ operation: "test.writer", command: "git", cwd, args })
          .pipe(Effect.map((r) => r.stdout.trim()));
      yield* fs.makeDirectory(source, { recursive: true });
      yield* fs.writeFileString(`${source}/rules.md`, "Invented rules\n");
      yield* git(source, ["init", "-b", "main"]);
      yield* git(source, ["add", "--", "."]);
      yield* git(source, [
        "-c",
        "user.name=Fixture Bot",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      ]);
      yield* git(root, ["clone", "--bare", "--", source, remote]);
      const config = Layer.succeed(MemoryConfig, {
        baseDirectory: root,
        directMainPush: true,
        repositories: [{ orgId, repoUrl: remote, path: "state" }],
      });
      const layer = Writer.layer.pipe(
        Layer.provideMerge(
          Memory.layer.pipe(
            Layer.provide(config),
            Layer.provide(Layer.succeed(Memory.MemorySyncHooks, { syncItems: () => Effect.void })),
          ),
        ),
        Layer.provide(Layer.succeed(Memory.MemoryRecoveryHooks, { notify: () => Effect.void })),
        Layer.provide(config),
        Layer.provide(Layer.succeed(Writer.MemoryWriterHooks, { notify: () => Effect.void })),
        Layer.provide(
          Layer.succeed(Writer.MemoryWriterAuthority, {
            resolve: () => Effect.die("no wake-up writes here"),
          }),
        ),
        Layer.provide(Scan.layer),
      );
      yield* Effect.gen(function* () {
        const memory = yield* Memory.Memory;
        const writer = yield* Writer.MemoryWriter;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_orgs (org_id, name, created_at)
        VALUES (${orgId}, 'Fixture', '2026-11-08T00:00:00.000Z')`;
        const paths = yield* memory.ensureCheckouts(orgId);
        yield* memory.prepareWakeup(orgId);
        const itemId = KinMemoryItemId.make("decision-0123456789abcdef");
        const decision = {
          itemId,
          title: "Which courier for the Lumen samples?",
          body: "Chose “Bluedart” over “DTDC”.",
          saidBy: "fixture-owner",
          trust: "owner" as const,
          source: "kin:chat:chat-1:message:message-1",
          chat: KinChatId.make("chat-1"),
          link: "card:widget-1",
        };
        expect(yield* writer.recordDecision(orgId, decision)).toEqual({ recorded: true });
        // Seen again (a retried tap, a restart), it is the same decision: nothing new is written.
        const head = yield* git(paths.writer, ["rev-parse", "main"]);
        expect(yield* writer.recordDecision(orgId, { ...decision, body: "Other words" })).toEqual({
          recorded: false,
        });
        expect(yield* git(paths.writer, ["rev-parse", "main"])).toBe(head);
        const saved = yield* memory.readItemQuietly(orgId, itemId);
        expect(saved.head).toMatchObject({
          kind: "decision",
          title: decision.title,
          path: `decisions/${itemId}.md`,
          sensitive: true,
          said_by: "fixture-owner",
          trust: "owner",
          source: decision.source,
          links: ["card:widget-1"],
          invalid_at: null,
        });
        expect(saved.body).toContain("Bluedart");
        expect(yield* git(remote, ["--git-dir=.", "log", "-1", "--format=%s", "main"])).toBe(
          `kin: decision ${itemId}`,
        );
        expect(yield* writer.retire(orgId, { itemId, by: "owner" })).toEqual({ retired: true });
        expect((yield* memory.readItemQuietly(orgId, itemId)).head.invalid_at).not.toBeNull();
        expect(yield* writer.restore(orgId, { itemId })).toEqual({ restored: true });
        expect((yield* memory.readItemQuietly(orgId, itemId)).head.invalid_at).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          gitLayer,
          NodeServices.layer,
          Persistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
        ),
      ),
      Effect.scoped,
    ),
);

// Review 14: an item retired by a path that left its grant (an older build, an L0 lead's shadow
// branch, a dream branch merged on GitHub) came back team-readable through the owner's Undo.
it.effect.each(["legacy", "shadow", "github"] as const)(
  "however an item was retired, nothing it was shared as reaches a shared turn again: %s",
  (path) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const vcs = yield* Vcs.VcsProcess;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = `${root}/seed`;
      const remote = `${root}/remote.git`;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcs
          .run({ operation: "test.writer", command: "git", cwd, args })
          .pipe(Effect.map((r) => r.stdout.trim()));
      const commit = (cwd: string, message: string) =>
        git(cwd, [
          "-c",
          "user.name=Fixture Bot",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-m",
          message,
        ]);
      const fields = { id: "known", kind: "claim", title: "Invented known", links: [] };
      const known = fixtureItem(fields);
      const retiredText = fixtureItem({ ...fields, invalid_at: "2026-11-08T00:00:00.000Z" });
      yield* fs.makeDirectory(`${source}/claims`, { recursive: true });
      yield* fs.writeFileString(`${source}/rules.md`, "Invented rules\n");
      yield* fs.writeFileString(`${source}/claims/known.md`, known);
      yield* git(source, ["init", "-b", "main"]);
      yield* git(source, ["add", "--", "."]);
      yield* commit(source, "fixture");
      yield* git(root, ["clone", "--bare", "--", source, remote]);
      const config = Layer.succeed(MemoryConfig, {
        baseDirectory: root,
        directMainPush: true,
        repositories: [{ orgId, repoUrl: remote, path: "state" }],
      });
      const owner = {
        saidBy: "fixture-owner",
        trust: "owner" as const,
        source: "fixture-owner-message",
        text: FIXTURE_SAID,
      };
      const level = path === "shadow" ? ("L0" as const) : ("L1" as const);
      const layer = Writer.layer.pipe(
        Layer.provideMerge(
          Memory.layer.pipe(
            Layer.provide(config),
            Layer.provide(Layer.succeed(Memory.MemorySyncHooks, { syncItems: () => Effect.void })),
          ),
        ),
        Layer.provide(Layer.succeed(Memory.MemoryRecoveryHooks, { notify: () => Effect.void })),
        Layer.provide(config),
        Layer.provide(Layer.succeed(Writer.MemoryWriterHooks, { notify: () => Effect.void })),
        Layer.provide(
          Layer.succeed(Writer.MemoryWriterAuthority, {
            resolve: (_org: KinOrgId, wakeupId: string) =>
              Effect.succeed({
                orgId,
                wakeupId,
                agentId,
                level,
                timeZone: "UTC",
                startedAt: "2026-11-08T00:00:00.000Z",
                eventIds: [],
                sources: new Map([["owner", owner]]),
              }),
          }),
        ),
        Layer.provide(Scan.layer),
      );
      yield* Effect.gen(function* () {
        const memory = yield* Memory.Memory;
        const writer = yield* Writer.MemoryWriter;
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Org', ${at})`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('owner', ${orgId}, 'owner', 'Owner', ${at})`;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES (${agentId}, ${orgId}, 'Lead', 'lead', 'owner', ${at})`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES ('owner-chat', ${orgId}, 'team_group', 0, ${at})`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
          VALUES (${agentId}, ${orgId}, 'Lead', ${level}, 0, '{}', '[]', 'owner-chat')`;
        yield* memory.ensureCheckouts(orgId);
        yield* memory.prepareWakeup(orgId);
        const id = KinMemoryItemId.make("known");
        const before = yield* memory.readItemQuietly(orgId, id);
        const share = authorise(orgId, id, fingerprint(before), "owner_setting");
        yield* share;
        assert(reaches("shared", before, yield* storedLabels(orgId)));
        const ended = Effect.gen(function* () {
          const labels = yield* storedLabels(orgId);
          return !labels.shared.has(id) && !labels.suggested.has(id);
        });

        if (path === "github") {
          // The owner merges a dream branch that retires it on GitHub; Kin only syncs.
          const outside = `${root}/outside`;
          yield* git(root, ["clone", "--", remote, outside]);
          yield* git(outside, ["checkout", "-b", "dream/2026-11-09"]);
          yield* fs.writeFileString(`${outside}/claims/known.md`, retiredText);
          yield* git(outside, ["add", "--", "."]);
          yield* commit(outside, "dream: retire known");
          yield* git(outside, ["checkout", "main"]);
          yield* git(outside, [
            "-c",
            "user.name=Fixture Bot",
            "-c",
            "user.email=fixture@example.invalid",
            "merge",
            "--no-ff",
            "-m",
            "Merge dream/2026-11-09",
            "dream/2026-11-09",
          ]);
          yield* git(outside, ["push", "origin", "main"]);
          yield* memory.syncCheckout(orgId);
          yield* writer.reconcileSharing(orgId);
          assert(yield* ended);
          const after = yield* memory.readItemQuietly(orgId, id);
          // Even as its old words, unretired, nothing lets the team read it.
          assert.isFalse(
            reaches(
              "shared",
              { ...after, head: { ...after.head, invalid_at: null } },
              yield* storedLabels(orgId),
            ),
          );
          return;
        }

        // A wake-up retires it: on the default branch (legacy) or the L0 lead's shadow branch.
        yield* writer.appendJournal(orgId, "wake0", ["Only a note."]);
        yield* writer.commitWakeup(orgId, "wake0", "completed");
        const branch = path === "shadow" ? Memory.shadowBranch(agentId) : "main";
        const { writer: writerPath } = yield* memory.ensureCheckouts(orgId);
        const base = yield* git(writerPath, ["rev-parse", `refs/heads/${branch}`]);
        yield* writer.stage(orgId, "wake1", {
          path: "claims/known.md",
          sourceEventId: "owner",
          content: retiredText,
        });
        const { commit: written } = yield* writer.commitWakeup(orgId, "wake1", "completed");
        if (path === "legacy") {
          // A grant left behind by a build whose retirement never cleared one.
          yield* share;
          yield* writer.reconcileSharing(orgId);
          assert(yield* ended);
          yield* share;
        } else assert.isFalse(yield* ended);
        const undo = {
          agentId,
          branch,
          base,
          commit: written,
          itemId: id,
          path: "claims/known.md",
        };
        expect((yield* writer.undoChange(orgId, undo))._tag).toBe("undone");
        const restored = yield* memory.readItemQuietly(orgId, id, { lead: agentId });
        expect(restored.head.invalid_at).toBeNull();
        expect(fingerprint(restored)).toBe(fingerprint(before));
        assert(yield* ended);
        assert.isFalse(reaches("shared", restored, yield* storedLabels(orgId)));
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          gitLayer,
          NodeServices.layer,
          Persistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_TEAM_MEMORY: "on" })),
        ),
      ),
      Effect.scoped,
    ),
);

// Clearing a chat deleted its messages and once left their words quoted in memory.
it.effect(
  "a cleared chat's words leave every item quoting them, branch by branch, and the items stay",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const vcs = yield* Vcs.VcsProcess;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = `${root}/seed`;
      const remote = `${root}/remote.git`;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcs
          .run({ operation: "test.writer", command: "git", cwd, args })
          .pipe(Effect.map((r) => r.stdout.trim()));
      const cleared = "kin:chat:cleared-chat:message:m-cleared";
      const item = (id: string, fields: Record<string, unknown>) =>
        fixtureItem({ id, kind: "claim", title: `Invented ${id}`, due: null, ...fields });
      yield* fs.makeDirectory(`${source}/claims`, { recursive: true });
      yield* fs.writeFileString(`${source}/rules.md`, "Invented rules\n");
      yield* fs.writeFileString(
        `${source}/claims/said.md`,
        item("said", { source: cleared, quote: FIXTURE_QUOTE }),
      );
      yield* fs.writeFileString(
        `${source}/claims/kept.md`,
        item("kept", { source: "kin:chat:kept-chat:message:m-kept", quote: FIXTURE_QUOTE }),
      );
      yield* git(source, ["init", "-b", "main"]);
      yield* git(source, ["add", "--", "."]);
      yield* git(source, [
        "-c",
        "user.name=Fixture Bot",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      ]);
      yield* git(root, ["clone", "--bare", "--", source, remote]);
      const config = Layer.succeed(MemoryConfig, {
        baseDirectory: root,
        directMainPush: true,
        repositories: [{ orgId, repoUrl: remote, path: "state" }],
      });
      const episodes: Array<{ operation: string; failure: string | undefined }> = [];
      const landed = yield* Queue.unbounded<void>();
      const landerHooks = Layer.succeed(MemoryLanderHooks, {
        settled: () => Queue.offer(landed, undefined).pipe(Effect.asVoid),
      });
      const layer = Writer.layer.pipe(
        Layer.provide(landerHooks),
        Layer.provideMerge(
          Memory.layer.pipe(
            Layer.provide(config),
            Layer.provide(Layer.succeed(Memory.MemorySyncHooks, { syncItems: () => Effect.void })),
          ),
        ),
        Layer.provideMerge(Repository.layer),
        Layer.provide(
          Layer.succeed(Memory.MemoryRecoveryHooks, {
            notify: () => Effect.void,
            writeEpisode: (_org: KinOrgId, operation: string, failure: string | undefined) =>
              Effect.sync(() => {
                episodes.push({ operation, failure });
              }),
          }),
        ),
        Layer.provide(config),
        Layer.provide(Layer.succeed(Writer.MemoryWriterHooks, { notify: () => Effect.void })),
        Layer.provide(
          Layer.succeed(Writer.MemoryWriterAuthority, {
            resolve: (_org: KinOrgId, wakeupId: string) =>
              Effect.succeed({
                orgId,
                wakeupId,
                agentId,
                level: "L0" as const,
                timeZone: "UTC",
                startedAt: "2026-11-08T00:00:00.000Z",
                eventIds: [],
                sources: new Map(),
              }),
          }),
        ),
        Layer.provide(Scan.layer),
      );
      yield* Effect.gen(function* () {
        const memory = yield* Memory.Memory;
        const writer = yield* Writer.MemoryWriter;
        const chats = yield* Repository.KinChatRepository;
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Org', ${at})`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('owner', ${orgId}, 'owner', 'Owner', ${at})`;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES (${agentId}, ${orgId}, 'Lead', 'lead', 'owner', ${at})`;
        for (const [chat, message] of [
          ["cleared-chat", "m-cleared"],
          ["kept-chat", "m-kept"],
        ] as const) {
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES (${chat}, ${orgId}, 'team_group', 1, ${at})`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at) VALUES (${`owner-${chat}`}, ${orgId}, ${chat}, 'person', 'owner', 'owner', ${at})`;
          yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
            author_member_id, author_role, kind, body, mentions_json, status, created_at)
          VALUES (${message}, ${orgId}, ${chat}, 1, 'human', 'owner', ${`owner-${chat}`}, 'owner',
            'text', ${FIXTURE_SAID}, '[]', 'posted', ${at})`;
        }
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES (${agentId}, ${orgId}, 'Lead', 'L0', 0, '{}', '[]', 'kept-chat')`;
        yield* memory.ensureCheckouts(orgId);
        yield* memory.prepareWakeup(orgId);
        // An L0 lead's wake-up leaves the same items on its shadow branch.
        yield* writer.appendJournal(orgId, "wake0", ["Only a note."]);
        yield* writer.commitWakeup(orgId, "wake0", "completed");
        yield* Queue.take(landed);
        const shadow = Memory.shadowBranch(agentId);
        const bare = (args: ReadonlyArray<string>) => git(root, [`--git-dir=${remote}`, ...args]);
        const show = (branch: string, path: string) => bare(["show", `${branch}:${path}`]);
        const heads = Effect.all([bare(["rev-parse", "main"]), bare(["rev-parse", shadow])]);

        // Nothing was deleted yet, so the sweep each sync runs changes nothing.
        const untouched = yield* heads;
        yield* writer.stripQuotes(orgId);
        assert.deepStrictEqual(yield* heads, untouched);

        yield* chats.clearChat({
          orgId,
          chatId: KinChatId.make("cleared-chat"),
          clearedAt: at,
          clearedAtMs: Date.parse(at),
        });
        // The remote refuses the default branch: the shadow branch is still stripped, and the
        // next sweep retries the default branch.
        const hook = `${remote}/hooks/pre-receive`;
        yield* fs.writeFileString(
          hook,
          '#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] && exit 1; done\nexit 0\n',
        );
        yield* fs.chmod(hook, 0o755);
        // Whether a clear's own event ran it or, after a crash, the sync at startup does.
        yield* writer.stripQuotes(orgId);
        assert.deepStrictEqual(episodes.at(-1), { operation: "deleted-quotes", failure: "remote" });
        assert.include(yield* show("main", "claims/said.md"), "quote:");
        assert.notInclude(yield* show(shadow, "claims/said.md"), "quote:");
        yield* fs.remove(hook);
        yield* writer.stripQuotes(orgId);
        assert.deepStrictEqual(episodes.at(-1), {
          operation: "deleted-quotes",
          failure: undefined,
        });
        for (const branch of ["main", shadow]) {
          const text = yield* show(branch, "claims/said.md");
          assert.notInclude(text, "quote:", branch);
          assert.include(text, "Invented fixture body.", branch);
          assert.include(text, `title: "Invented `, branch);
          assert.include(yield* show(branch, "claims/kept.md"), `quote: "${FIXTURE_QUOTE}"`);
        }
        const done = yield* heads;
        yield* writer.stripQuotes(orgId);
        assert.deepStrictEqual(yield* heads, done);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          gitLayer,
          NodeServices.layer,
          Persistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
        ),
      ),
      Effect.scoped,
    ),
);
