import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { kinSecretsTest } from "./layer.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it, vi } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  AuthStandardClientScopes,
  EnvironmentId,
  KinAgentId,
  KinMemoryItemId,
  KinPersonId,
  KinChatId,
  KinWakeupId,
  KinOrgId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Vcs from "../../vcs/VcsProcess.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KEY_SENT_STORED } from "../chat/keySent.ts";
import * as KinChatRepository from "../chat/KinChatRepository.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { authorityLayer, startWakeupRun } from "../chat/WakeupAuthority.testkit.ts";
import { environment } from "../chat/TaskCard.testkit.ts";
import * as Kin from "../layer.ts";
import * as Memory from "../memory/Memory.ts";
import { parseFrontMatter } from "../memory/frontMatter.ts";
import * as Cache from "../memory/MemoryCache.ts";
import { MemoryConfig } from "../memory/MemoryConfig.ts";
import { MemoryLanderHooks } from "../memory/MemoryLander.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import * as Scan from "../memory/secretScan.ts";
import { authorise, fingerprint, storedLabels, visibility } from "../memory/sensitivity.ts";
import * as TriggerService from "../triggers/KinTriggerService.ts";
import { fixtureItem } from "../memory/__fixtures__/items.ts";
import { fakeRepository } from "../memory/__fixtures__/repository.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { KinHandoff } from "./Handoff.ts";
import { KinTeam } from "../team/KinTeam.ts";
import { SHARED_REFUSAL } from "./Audience.ts";
import { ownerOnlyWakeup } from "./Audience.testkit.ts";
import { markOutside, outsideToolAllowed, stampReads, storedStamp } from "./OutsideContent.ts";
import * as Lead from "./LeadMemory.ts";
import * as KinSchedules from "../triggers/kinSchedules.ts";
import { recordingSchedules } from "../triggers/kinSchedules.testkit.ts";
import * as Registry from "./KinLeadRegistry.ts";
import { KinLeadToolkit } from "./mcp/tools.ts";
import { handlers } from "./mcp/handlers.ts";

const threadId = ThreadId.make("fixture-lead-thread");
const agentId = KinAgentId.make("fixture-lead");
const providerInstanceId = ProviderInstanceId.make("codex");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("fixture"),
  requestNamespace: "fixture",
  issuedAt: 0,
  capabilities: new Set(),
  client: undefined,
  thread: { threadId, providerSessionId: "fixture", providerInstanceId },
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "fixture", version: "1" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const registration = McpHttpServer.toolkitRegistration(KinLeadToolkit, handlers).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(Layer.mock(KinHandoff)({})),
  Layer.provide(Layer.mock(KinTeam)({})),
  Layer.provide(
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), providerInstanceId }),
    }),
  ),
);
const runtime = Kin.layer.pipe(
  Layer.provide(kinSecretsTest),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
  Layer.provideMerge(environment),
  Layer.provideMerge(authorityLayer),
);
const decodeWrite = Schema.decodeUnknownEffect(Lead.WriteInput);
/** A read from a turn only the owner reads: the whole item. */
const whole = (read: typeof Lead.ReadResult.Type) => {
  if (!("head" in read)) throw new Error("Expected the whole item");
  return read;
};
const decodeDefer = Schema.decodeUnknownEffect(Lead.DeferInput);
const decodeSearch = Schema.decodeEffect(Lead.SearchInput);
const decodeRead = Schema.decodeEffect(Lead.ReadInput);

it.effect("searches memory by words and opens index paths within the turn's audience", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const orgId = KinOrgId.make("tidewater");
    const ownerPersonId = KinPersonId.make(`${orgId}:owner`);
    const wakeupId = "memory-words";
    const repository = fakeRepository(fs);
    yield* fs.makeDirectory(`${root}/memory/memory/.git/objects`, { recursive: true });
    yield* fs.makeDirectory(`${root}/memory/memory/.git/refs`, { recursive: true });
    yield* fs.makeDirectory(`${root}/memory/memory-read`);
    for (const [id, body, sensitive] of [
      ["private", "The East Dock is reserved.", true],
      ["spare", "Dispatch closes at six.", false],
      ["team", "The East Dock opens at six.", false],
    ] as const) {
      repository.files.set(
        `claims/${id}-note.md`,
        fixtureItem({ id, kind: "claim", due: null, sensitive }).replace(
          "Invented fixture body.",
          body,
        ),
      );
    }
    const memoryLayer = Memory.layer.pipe(
      Layer.provide(repository.layer),
      Layer.provide(Layer.succeed(Memory.MemoryRecoveryHooks, { notify: () => Effect.void })),
      Layer.provide(
        Layer.succeed(MemoryConfig, {
          baseDirectory: root,
          repositories: [{ orgId, path: "memory", repoUrl: "unused" }],
        }),
      ),
    );
    const leadLayer = Lead.layer.pipe(
      Layer.provideMerge(memoryLayer),
      Layer.provide(
        Layer.mock(KinIdentity)({
          owner: { _tag: "person", orgId, personId: ownerPersonId },
          isAgentThread: (id) => id === threadId,
          isLeadThread: (id) => id === threadId,
          resolveAgent: () =>
            Effect.succeed({
              _tag: "agent",
              orgId,
              agentId,
              ownerPersonId,
              threadId,
            }),
        }),
      ),
      Layer.provide(Layer.mock(Writer.MemoryWriter)({})),
      Layer.provide(Layer.mock(Writer.MemoryWriterAuthority)({})),
      Layer.provide(Layer.mock(KinSchedules.KinSchedules)({})),
      Layer.provide(Layer.mock(KinChatRepository.KinChatRepository)({})),
      Layer.provide(NodeCrypto.layer),
    );
    yield* ownerOnlyWakeup({ orgId, agentId, wakeupId });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_leads SET thread_id = ${threadId} WHERE org_id = ${orgId}`;
    yield* sql`UPDATE kin_wakeups SET thread_id = ${threadId}, status = 'running', audience = 'owner_only'
      WHERE wakeup_id = ${wakeupId}`;
    yield* sql`INSERT INTO kin_team_memory (org_id, is_on, set_by, set_at)
      VALUES (${orgId}, 1, ${ownerPersonId}, 0)`;
    yield* Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const lead = yield* Lead.LeadMemory;
      yield* memory.anchor(orgId, "main", repository.head());
      for (const id of ["spare", "team"]) {
        const item = yield* memory.readItemQuietly(orgId, KinMemoryItemId.make(id));
        yield* authorise(orgId, id, fingerprint(item), "owner_setting");
      }
      const searchByWords = yield* decodeSearch({
        text: "eAst DoCK",
      });
      const ownerMatches = yield* lead.search(scope, searchByWords);
      expect.soft(ownerMatches.map(({ id }) => id).toSorted()).toEqual(["private", "team"]);
      const byPath = yield* lead
        .read(scope, yield* decodeRead({ id: "claims/team-note.md" }))
        .pipe(Effect.result);
      expect
        .soft(yield* sql`SELECT item_id FROM kin_memory_reads WHERE org_id = ${orgId}`)
        .toEqual([{ item_id: "team" }]);
      const byId = yield* lead.read(scope, yield* decodeRead({ id: "team" })).pipe(Effect.result);
      expect.soft(byPath).toEqual(byId);

      yield* sql`UPDATE kin_wakeups SET audience = 'shared' WHERE wakeup_id = ${wakeupId}`;
      const sharedMatches = yield* lead.search(scope, { ...searchByWords, limit: 1 });
      expect.soft(sharedMatches).toEqual([expect.objectContaining({ id: "team" })]);
      expect.soft(sharedMatches[0]).not.toHaveProperty("body");
      const alsoShared = yield* lead.search(scope, searchByWords);
      expect.soft(alsoShared.map(({ id }) => id)).toEqual(["team"]);
      const hidden = yield* lead
        .read(scope, yield* decodeRead({ id: "claims/private-note.md" }))
        .pipe(Effect.flip);
      const absent = yield* lead
        .read(scope, yield* decodeRead({ id: "claims/missing.md" }))
        .pipe(Effect.flip);
      expect.soft(hidden.reason).toBe("not_found");
      expect.soft(hidden.message).toBe(absent.message);
      expect
        .soft(yield* sql`SELECT item_id FROM kin_memory_reads WHERE org_id = ${orgId}`)
        .toEqual([{ item_id: "team" }]);
    }).pipe(Effect.provide(leadLayer));
  }).pipe(
    Effect.provide(
      Layer.merge(
        NodeServices.layer,
        KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
      ),
    ),
    Effect.scoped,
  ),
);

it.live(
  "lead tools isolate organizations, record reads, enforce retries and journal through the git writer",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const vcs = yield* Vcs.VcsProcess;
      const root = yield* fs.makeTempDirectoryScoped();
      const seed = `${root}/seed`;
      const remote = `${root}/fixture.git`;
      yield* fs.makeDirectory(seed);
      const git = Effect.fn("LeadMemoryTest.git")(
        (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
          vcs
            .run({
              operation: "test.lead",
              command: "git",
              cwd,
              args: cwd.endsWith(".git") ? [`--git-dir=${cwd}`, ...args] : args,
              allowNonZeroExit: true,
              ...(env ? { env } : {}),
            })
            .pipe(
              Effect.map((r) => {
                assert.strictEqual(r.exitCode, 0, r.stderr);
                return r.stdout.trim();
              }),
            ),
      );
      yield* git(seed, ["init", "-b", "main"]);
      yield* fs.writeFileString(`${seed}/rules.md`, "Invented fixture rules\n");
      yield* fs.writeFileString(`${seed}/INDEX.md`, "As of 2026-11-08T00:00:00.000Z\n");
      yield* fs.makeDirectory(`${seed}/claims`);
      yield* fs.writeFileString(
        `${seed}/claims/a.md`,
        fixtureItem({
          id: "a-item",
          kind: "claim",
          due: null,
          review_by: "2000-01-01",
          invalid_at: "2000-01-01",
          superseded_by: "spare-item",
          what: `Invented maintenance window ${"detail ".repeat(40)}`,
        }),
      );
      // One thing the team can know and one for the owner alone; `a-item` was never labelled.
      yield* fs.writeFileString(
        `${seed}/claims/team.md`,
        fixtureItem({ id: "team-item", kind: "claim", due: null, sensitive: false }),
      );
      yield* fs.writeFileString(
        `${seed}/claims/private.md`,
        fixtureItem({ id: "private-item", kind: "claim", due: null, sensitive: true }),
      );
      yield* fs.writeFileString(
        `${seed}/claims/spare.md`,
        fixtureItem({ id: "spare-item", kind: "claim", due: null, links: ["spare"] }),
      );
      yield* fs.makeDirectory(`${seed}/deferrals`);
      for (const id of ["close-me", "cancel-me", "invalidate-me", "foreign-me"]) {
        yield* fs.writeFileString(
          `${seed}/deferrals/${id}.md`,
          fixtureItem({
            id,
            chat: "stored-chat",
            what: "Original task",
            source_event: "original-event",
          }),
        );
      }
      yield* git(seed, ["add", "--", "."]);
      // Saved before the owner's message below, so his word in chat may let the team know them.
      const before = "2020-01-01T00:00:00Z";
      yield* git(
        seed,
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-m",
          "fixture",
        ],
        { GIT_COMMITTER_DATE: before, GIT_AUTHOR_DATE: before },
      );
      yield* git(root, ["clone", "--bare", seed, remote]);
      const kin = yield* Kin.KinServer;
      const services = Option.getOrThrow(kin.services);
      const identity = Context.get(services, KinIdentity);
      const chats = Context.get(services, KinChatService);
      yield* pairSession(AuthSessionId.make("owner"));
      const [person] = yield* identity.resolve({
        sessionId: AuthSessionId.make("owner"),
        subject: "browser",
        method: "browser-session-cookie",
        scopes: AuthStandardClientScopes,
      });
      assert.isDefined(person);
      const orgId = person!.orgId;
      const sql = yield* SqlClient.SqlClient;
      // The journal is filed under the company's day, here UTC's, on any host.
      yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'UTC', '08:00', '18:00', '02:00',
          0, 1, '09:00', '{}') ON CONFLICT (org_id) DO UPDATE SET time_zone = 'UTC'`;
      yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES (${agentId}, ${orgId}, 'Fixture Lead', 'lead', ${person!.personId}, '2026-11-08T00:00:00.000Z')`;
      const chat = yield* chats.createDirect(person!, { orgId, agentId });
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id) VALUES (${agentId}, ${orgId}, 'Fixture Lead', 'L1', 0, ${threadId}, '{}', '[]', ${chat.chatId})`;
      yield* identity.registerAgentThread({ orgId, agentId, threadId });
      const message = yield* chats.send(person!, {
        chatId: chat.chatId,
        body: "Invented request: the demo client wants  every report as a PDF. Me despido con «Un abrazo, Rhea».",
        clientMessageId: "fixture",
      });
      const run = yield* startWakeupRun(threadId, "fixture-wakeup");
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) VALUES ('fixture-wakeup', ${orgId}, ${agentId}, ${threadId}, ${run.id}, 'fixture', 1794096000000, 'running', '["fixture-event"]', 'owner_only')`;
      const event = {
        _tag: "chat.message",
        orgId,
        agentId,
        eventId: "fixture-event",
        receivedAt: "2026-11-08T00:00:00.000Z",
        dedupeKey: null,
        provenance: message.author,
        chatId: chat.chatId,
        messageId: message.messageId,
      };
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id) VALUES ('fixture-event', ${orgId}, ${agentId}, 'chat.message', 'P0', ${JSON.stringify(event)}, 0, 0, 'claimed', 'fixture-wakeup')`;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('fixture-member', ${orgId}, 'fixture-member', 'Member', '2026-11-08T00:00:00.000Z')`;
      // Gone from the chat until the shared turn below brings them back.
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at, left_at) VALUES ('fixture-member-membership', ${orgId}, ${chat.chatId}, 'person', 'fixture-member', 'member', '2026-11-08T00:00:00.000Z', '2026-11-08T00:00:00.000Z')`;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
          author_member_id, author_role, kind, body, mentions_json, status, created_at)
        VALUES ('member-message', ${orgId}, ${chat.chatId}, 99, 'human', 'fixture-member',
          'fixture-member-membership', 'member', 'text', 'Invented teammate note', '[]', 'posted',
          '2026-11-08T00:00:00.000Z')`;
      const memberEvent = {
        ...event,
        eventId: "member-event",
        messageId: "member-message",
        provenance: {
          _tag: "human",
          personId: "fixture-member",
          memberId: "fixture-member-membership",
        },
      };
      // Something other than the owner's message in the same turn, which stays the owner's alone.
      const routineEvent = {
        _tag: "routine",
        orgId,
        agentId,
        eventId: "routine-event",
        receivedAt: "2026-11-08T00:00:00.000Z",
        dedupeKey: null,
        provenance: { _tag: "system" },
        routine: "morning_brief",
      };
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id) VALUES ('routine-event', ${orgId}, ${agentId}, 'routine', 'P2', ${JSON.stringify(routineEvent)}, 0, 0, 'claimed', 'fixture-wakeup')`;
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state) VALUES ('member-event', ${orgId}, ${agentId}, 'chat.message', 'P0', ${JSON.stringify(memberEvent)}, 0, 0, 'queued')`;
      const other = KinOrgId.make("fixture-other");
      yield* sql`INSERT INTO kin_orgs VALUES (${other}, 'Other', '2026-11-08T00:00:00.000Z')`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES ('other-chat', ${other}, 'team_group', 0, '2026-11-08T00:00:00.000Z')`;
      // The second repository has a different item, so searches cannot pass by returning an empty set.
      const remoteB = `${root}/other.git`;
      yield* fs.writeFileString(
        `${seed}/claims/a.md`,
        fixtureItem({ id: "b-item", kind: "claim", due: null }),
      );
      yield* git(seed, ["add", "--", "."]);
      yield* git(seed, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "other",
      ]);
      yield* git(root, ["clone", "--bare", seed, remoteB]);
      const notices: string[] = [];
      const recovery = Layer.succeed(Memory.MemoryRecoveryHooks, {
        notify: (notice) =>
          Effect.sync(() => {
            notices.push(notice.reason);
          }),
      });
      const memoryLayer = Memory.layer.pipe(
        Layer.provide(recovery),
        Layer.provide(
          TriggerService.syncHooksLayer.pipe(
            Layer.provide(TriggerService.layer),
            Layer.provide(KinChatRepository.layer),
          ),
        ),
      );
      // Runs before the lead's cancel reads the item: between its gate and its transaction.
      const beforeRead = { effect: Effect.void as Effect.Effect<void> };
      const hookedMemory = Layer.effect(
        Memory.Memory,
        Effect.gen(function* () {
          const memory = yield* Memory.Memory;
          return Memory.Memory.of({
            ...memory,
            readItemQuietly: (...args) =>
              Effect.suspend(() => beforeRead.effect).pipe(
                Effect.andThen(memory.readItemQuietly(...args)),
              ),
          });
        }),
      ).pipe(Layer.provideMerge(memoryLayer));
      // A wake's commit reaches the remote from the lander, after commitWakeup returns.
      const landings = yield* Queue.unbounded<void>();
      const published = Effect.fn("LeadMemoryTest.published")(function* (commit: string) {
        const present = vcs
          .run({
            operation: "test.lead",
            command: "git",
            cwd: remote,
            args: [`--git-dir=${remote}`, "cat-file", "-e", `${commit}^{commit}`],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((r) => r.exitCode === 0));
        while (!(yield* present)) yield* Queue.take(landings);
        return commit;
      });
      const writer = Writer.layer.pipe(
        Layer.provide(
          Layer.succeed(MemoryLanderHooks, {
            settled: () => Queue.offer(landings, undefined).pipe(Effect.asVoid),
          }),
        ),
        Layer.provideMerge(Lead.authority),
        Layer.provide(Cache.layer),
        Layer.provide(Scan.layer),
        Layer.provide(Layer.succeed(Writer.MemoryWriterHooks, { notify: () => Effect.void })),
        Layer.provide(recovery),
      );
      const nativeSaves: KinSchedules.SaveInput[] = [];
      const nativeCancels: string[] = [];
      const toolkit = registration.pipe(
        Layer.provideMerge(Lead.layer),
        Layer.provide(recordingSchedules(nativeSaves, nativeCancels)),
        Layer.provideMerge(writer),
        Layer.provideMerge(hookedMemory),
        Layer.provideMerge(Registry.layer),
        Layer.provide(Layer.succeedContext(services)),
        Layer.provide(
          Layer.succeed(MemoryConfig, {
            baseDirectory: `${root}/state`,
            directMainPush: true,
            repositories: [
              { orgId, path: "a", repoUrl: remote },
              { orgId: other, path: "b", repoUrl: remoteB },
            ],
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* Lead.LeadMemory;
        const registry = yield* Registry.KinLeadRegistry;
        yield* registry.register(threadId, {
          orgId,
          agentId,
          wakeupId: KinWakeupId.make("fixture-wakeup"),
          level: "L1",
        });
        const server = yield* McpServer.McpServer;
        // Replace the fiber context with only what the /kin/mcp endpoint provides when tools/list runs.
        const visible = (invocation: McpInvocationScope) =>
          Effect.sync(() =>
            server.tools
              .filter(({ annotations }) =>
                Context.getOrUndefined(
                  annotations,
                  McpSchema.EnabledWhen,
                )?.(client.initializePayload),
              )
              .map(({ tool }) => tool.name),
          ).pipe(
            Effect.updateContext((_: Context.Context<never>) =>
              Context.make(McpInvocationContext, invocation).pipe(
                Context.add(KinIdentity, identity),
              ),
            ),
          );
        assert.sameMembers(yield* visible(scope), [
          "kin_leads",
          "kin_computer",
          "agent_update",
          "people_read",
          "people_update",
          "away_set",
          "kin_hand_off",
          "kin_take_private",
          "kin_relay",
          "team_open",
          "team_say",
          "kin_ask",
          "kin_ask_close",
          "kin_ask_person",
          "kin_chart",
          "kin_visual",
          "kin_send",
          "kin_skip",
          "kin_react",
          "message_withdraw",
          "message_replace",
          "memory_search",
          "memory_read",
          "memory_write",
          "memory_label",
          "kin_defer",
          "mail_rule",
          "kin_schedule",
          "kin_cancel",
          "kin_journal",
          "kin_github_comment",
          "kin_github_diff",
          "kin_github_read",
          "kin_github_review",
          "kin_github_review_ask",
          "kin_github_watch",
          "kin_github_link",
        ]);
        for (const thread of [
          undefined,
          { ...scope.thread!, subagent: true },
          { ...scope.thread!, threadId: ThreadId.make("ordinary") },
        ]) {
          assert.deepStrictEqual(yield* visible({ ...scope, thread }), []);
          assert.strictEqual(
            (yield* service.search({ ...scope, thread }, {}).pipe(Effect.flip)).reason,
            "not_allowed",
          );
        }
        const workerThread = ThreadId.make("registered-worker");
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES ('worker', ${orgId}, 'Worker', 'builder', ${person!.personId}, '2026-11-08T00:00:00.000Z')`;
        yield* identity.registerAgentThread({
          orgId,
          agentId: KinAgentId.make("worker"),
          threadId: workerThread,
        });
        assert.deepStrictEqual(
          yield* visible({ ...scope, thread: { ...scope.thread!, threadId: workerThread } }),
          [],
        );
        const memory = yield* Memory.Memory;
        yield* memory.prepareWakeup(orgId, "fixture-wakeup");
        yield* memory.prepareWakeup(other, "other-wakeup");
        // The owner let the team know `team-item` before this test, so a stored row says so.
        const teamItem = yield* memory.readItemQuietly(orgId, KinMemoryItemId.make("team-item"));
        yield* authorise(orgId, "team-item", fingerprint(teamItem), "owner_setting");
        const claims = service
          .search(scope, { kind: "claim" })
          .pipe(Effect.map((items) => items.map((item) => item.id).toSorted()));
        assert.deepStrictEqual(yield* claims, [
          "a-item",
          "private-item",
          "spare-item",
          "team-item",
        ]);
        assert.strictEqual(
          (yield* service.read(scope, { id: KinMemoryItemId.make("b-item") }).pipe(Effect.flip))
            .reason,
          "not_found",
        );
        const toolRead = yield* server
          .callTool({ name: "memory_read", arguments: { id: "a-item" } })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(KinIdentity, identity),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        assert.isFalse(toolRead.isError);
        assert.include(JSON.stringify(toolRead), "a-item");
        // A hit carries enough to choose what to read; the rest of its front matter is a read away.
        const toolSearch = yield* server
          .callTool({ name: "memory_search", arguments: { kind: "claim" } })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(KinIdentity, identity),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        assert.isFalse(toolSearch.isError);
        const hits = toolSearch.structuredContent as typeof Lead.SearchResult.Encoded;
        assert.deepStrictEqual(
          ["a-item", "spare-item"].map((id) => hits.find((hit) => hit.id === id)),
          [
            {
              id: "a-item",
              kind: "claim",
              title: "Invented service maintenance",
              what: `Invented maintenance window ${"detail ".repeat(40)}`.slice(0, 199) + "…",
              status: "open",
              due: null,
              reviewOverdue: false,
              misleading: true,
              supersededBy: "spare-item",
              duplicate: false,
            },
            {
              id: "spare-item",
              kind: "claim",
              title: "Invented service maintenance",
              status: "open",
              due: null,
              reviewOverdue: true,
              duplicate: false,
            },
          ],
        );
        const opened = yield* service.read(scope, { id: KinMemoryItemId.make("a-item") });
        assert.isTrue("head" in opened && !opened.reviewOverdue);
        assert.isTrue("head" in opened && opened.misleading);
        assert.lengthOf(
          yield* sql`SELECT 1 FROM kin_memory_reads WHERE org_id = ${orgId} AND item_id = 'a-item'`,
          1,
        );
        assert.lengthOf(
          yield* sql`SELECT 1 FROM kin_memory_reads WHERE org_id = ${orgId} AND item_id = 'b-item'`,
          0,
        );
        const closable = whole(
          yield* service.read(scope, { id: KinMemoryItemId.make("close-me") }),
        );
        const closeInput = yield* decodeWrite({
          op: "update",
          sourceEventId: "fixture-event",
          item: { ...closable.head, body: closable.body, status: "done", sensitive: true },
        });
        for (const changed of [
          { what: "Forged task" },
          { on_due: "ask" as const },
          { chat: KinChatId.make("foreign-chat") },
        ]) {
          assert.strictEqual(
            (yield* service
              .write(scope, {
                ...closeInput,
                item: { ...closeInput.item, ...changed },
              })
              .pipe(Effect.flip)).reason,
            "not_allowed",
          );
        }
        yield* service.write(scope, closeInput);
        for (const [id, op, status, invalid_at] of [
          ["cancel-me", "update", "cancelled", null],
          ["invalidate-me", "invalidate", "open", "2026-11-08T00:00:00.000Z"],
        ] as const) {
          const item = whole(yield* service.read(scope, { id: KinMemoryItemId.make(id) }));
          yield* service.write(
            scope,
            yield* decodeWrite({
              op,
              sourceEventId: "fixture-event",
              item: { ...item.head, body: item.body, status, invalid_at, sensitive: true },
            }),
          );
        }
        const input = yield* decodeWrite({
          op: "create",
          item: {
            id: "new-claim",
            kind: "claim",
            title: "Invented claim",
            body: "Invented body",
            status: "open",
            due: null,
            recorded_at: "2026-11-08T00:00:00.000Z",
            valid_from: "2026-11-08T00:00:00.000Z",
            invalid_at: null,
            superseded_by: null,
            source: "forged",
            said_by: "forged",
            trust: "owner",
            links: [],
            sensitive: false,
          },
          sourceEventId: "fixture-event",
        });
        const forged = yield* decodeWrite({
          ...input,
          item: { ...input.item, chat: "other-chat", source_event: "forged-event" },
        });
        assert.strictEqual(
          (yield* service.write(scope, forged).pipe(Effect.flip)).message,
          "Only deferrals carry `chat`. Leave it out.",
        );
        assert.notProperty(forged.item, "source_event");
        assert.strictEqual(
          (yield* service
            .write(scope, {
              ...input,
              item: {
                ...input.item,
                id: KinMemoryItemId.make("forged-deferral"),
                kind: "deferral",
              },
            })
            .pipe(Effect.flip)).message,
          "Use kin_defer to write deferrals.",
        );
        // What the owner said is kept only with their words from the cited message of this turn.
        const refusedQuote = (write: typeof input) =>
          service.write(scope, write).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        assert.include(yield* refusedQuote(input), "pass quote");
        for (const [quote, sourceEventId, refusal] of [
          ["The demo client prefers PDF reports", "fixture-event", "isn't in the message"],
          ["Invented teammate note", "fixture-event", "isn't in the message"],
          ["Invented teammate note", "member-event", "Kin record not found."],
        ] as const)
          assert.include(yield* refusedQuote({ ...input, quote, sourceEventId }), refusal);
        const quoted = { ...input, quote: "The demo client wants every report as a PDF" };
        const before = yield* sql`SELECT * FROM kin_lead_tool_calls ORDER BY call_key`;
        const misspelt = yield* decodeWrite({
          ...quoted,
          item: { ...quoted.item, titel: "Invented claim" },
        }).pipe(
          Effect.flatMap((write) => service.write(scope, write)),
          Effect.result,
        );
        assert.strictEqual(misspelt._tag, "Failure");
        if (misspelt._tag === "Failure")
          assert.include(
            misspelt.failure.message,
            'Memory item takes no "titel"; pass one of: id, kind, title, status, due, what, on_due, on, every, owner, tz, quiet_hours, recorded_at, valid_from, invalid_at, superseded_by, review_by, source, said_by, trust, links, sender_mail_voice, chat, body, sensitive.',
          );
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM kin_lead_tool_calls ORDER BY call_key`,
          before,
        );
        assert.deepStrictEqual(yield* service.write(scope, quoted), { itemId: "new-claim" });
        assert.deepStrictEqual(yield* service.write(scope, quoted), { itemId: "new-claim" });
        const closing = "Me despido con «Un abrazo, Rhea».";
        const writeVoice = yield* server
          .callTool({
            name: "memory_write",
            arguments: {
              ...quoted,
              quote: closing,
              item: {
                ...quoted.item,
                id: "rhea-mail-closing",
                title: "Despedida de Rhea",
                body: closing,
                sensitive: true,
                sender_mail_voice: true,
              },
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(KinIdentity, identity),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        assert.isFalse(writeVoice.isError, JSON.stringify(writeVoice));
        assert.strictEqual(
          (yield* service
            .write(scope, { ...input, item: { ...input.item, body: "Different" } })
            .pipe(Effect.flip)).message,
          "Memory item new-claim was already written differently in this wake-up. Repeat the same call, or use a new id.",
        );
        assert.strictEqual(
          (yield* service
            .write(scope, {
              ...input,
              op: "update",
              item: { ...input.item, id: KinMemoryItemId.make("b-item") },
            })
            .pipe(Effect.flip)).reason,
          "not_found",
        );
        assert.strictEqual(
          (yield* service
            .write(scope, { ...input, sourceEventId: "foreign-event" })
            .pipe(Effect.flip)).reason,
          "not_found",
        );
        assert.strictEqual(
          (yield* service.write(scope, { ...input, op: "update" }).pipe(Effect.flip)).reason,
          "not_found",
        );
        const { body, ...fields } = input.item;
        assert.deepStrictEqual(
          yield* service.write(scope, {
            sourceEventId: input.sourceEventId,
            quote: quoted.quote,
            item: { body, ...fields },
            op: input.op,
          }),
          { itemId: "new-claim" },
        );
        // K055: a create needs no id; it is the title's slug, numbered past what is taken.
        const {
          id: _id,
          recorded_at: _recorded,
          valid_from: _valid,
          invalid_at: _invalid,
          superseded_by: _superseded,
          source: _source,
          said_by: _speaker,
          links: _links,
          ...unnamed
        } = quoted.item;
        const fresh = yield* decodeWrite({ ...quoted, item: unnamed });
        assert.deepStrictEqual(yield* service.write(scope, fresh), { itemId: "invented-claim" });
        assert.deepStrictEqual(yield* service.write(scope, fresh), { itemId: "invented-claim" });
        for (const [changed, itemId] of [
          [{ body: "Another invented body" }, "invented-claim-2"],
          [{ title: "A item" }, "a-item-2"],
        ] as const)
          assert.deepStrictEqual(
            yield* service.write(scope, { ...fresh, item: { ...unnamed, ...changed } }),
            { itemId: KinMemoryItemId.make(itemId) },
          );
        assert.strictEqual(
          (yield* service.write(scope, { ...fresh, op: "update" }).pipe(Effect.flip)).message,
          "update needs `id`: the item's id, from memory_search.",
        );
        const deferred = yield* decodeDefer({
          what: "Invented maintenance",
          due: "2026-11-13T09:00:00+05:30",
          onDue: "ask",
          chatId: chat.chatId,
          sourceEventId: "fixture-event",
        });
        const first = yield* service.defer(scope, deferred);
        assert.deepStrictEqual(yield* service.defer(scope, deferred), first);
        assert.deepStrictEqual(
          yield* service.defer(scope, { ...deferred, itemId: first.itemId }),
          first,
        );
        const second = yield* service.defer(scope, { ...deferred, what: "Another invented task" });
        assert.notStrictEqual(second.itemId, first.itemId);
        // Each keeps the stamp its turn had when it was made: none here, and a retry after a read
        // keeps none; one made after the read carries it.
        const madeUnder = (itemId: string) => storedStamp(orgId, `memory-item:${itemId}`);
        assert.strictEqual(yield* madeUnder(first.itemId), "");
        const fixtureTurn = { orgId, wakeupId: "fixture-wakeup" };
        yield* markOutside(fixtureTurn, "web:example.org");
        assert.deepStrictEqual(yield* service.defer(scope, deferred), first);
        assert.strictEqual(yield* madeUnder(first.itemId), "");
        const afterPage = yield* service.defer(scope, {
          ...deferred,
          what: "Invented after a page",
        });
        assert.deepStrictEqual(stampReads((yield* madeUnder(afterPage.itemId)) ?? ""), [
          { k: "web", host: "example.org" },
        ]);
        yield* sql`DELETE FROM kin_wakeup_outside_reads WHERE wakeup_id = 'fixture-wakeup'`;
        // Every follow-up says what its due run does, whoever it is for.
        assert.strictEqual(first.scheduled, "due_card");
        assert.strictEqual(
          first.note,
          "No question was posted. Planned for its due time: a card asking to start, move or cancel it; Kin checks then who and what still stand. Nothing starts on its own then, so confirm that they will be asked, not that it will start.",
        );
        // A due start asks first while LEAD-11's stop switch is unbuilt: the note says so.
        for (const [onDue, ask, scheduled, asks, planned] of [
          ["remind", undefined, "reminder", undefined, "a reminder"],
          ["start", undefined, "start", undefined, "a card asking to start, move or cancel it"],
          ["chase", undefined, "chase_ping", { name: "Owner" }, "a ping to Owner"],
          ["chase", "Memb", "chase_ping", { name: "Member" }, "a ping to Member"],
        ] as const) {
          const set = yield* service.defer(scope, {
            ...deferred,
            what: `Invented ${onDue} ${ask ?? "self"}`,
            onDue,
            ...(ask === undefined ? {} : { ask }),
          });
          assert.strictEqual(set.scheduled, scheduled, `${onDue} ${ask}`);
          assert.include(set.note, `No question was posted. Planned for its due time: ${planned};`);
          assert.deepStrictEqual(set.asks, asks, `${onDue} ${ask}`);
        }
        // Who to ask is named as people are found here, and kept as the item's person.
        const askMember = { ...deferred, what: "Invented ask", ask: "Memb" };
        const asked = yield* service.defer(scope, askMember);
        assert.deepStrictEqual(yield* service.defer(scope, askMember), asked);
        // Nothing is asked yet: the result names who Kin wakes the lead to ask, and their day
        // back when they are away at that time.
        assert.deepStrictEqual(asked.asks, { name: "Member" });
        assert.strictEqual(asked.scheduled, "ask_follow_up");
        assert.strictEqual(
          asked.note,
          "No question was posted. Planned for its due time: a follow-up to ask Member; Kin checks then who and what still stand.",
        );
        yield* sql`UPDATE kin_people SET away_until = '2026-11-16'
          WHERE org_id = ${orgId} AND person_id = 'fixture-member'`;
        const whileAway = yield* service.defer(scope, { ...askMember, what: "Invented ask, away" });
        assert.deepStrictEqual(whileAway.asks, { name: "Member", back: "2026-11-16" });
        assert.include(whileAway.note, " Recorded return date: 2026-11-16.");
        yield* sql`UPDATE kin_people SET away_until = NULL
          WHERE org_id = ${orgId} AND person_id = 'fixture-member'`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
          VALUES ('other-meera', ${other}, 'meera', 'Meera', '2026-11-08T00:00:00.000Z')`;
        for (const [ask, onDue, refusal] of [
          ["Meera", "ask", "No one called Meera is in the company."],
          ["Nobody", "chase", "No one called Nobody is in the company."],
          ["Member", "remind", "ask names who to ask or chase"],
        ] as const)
          assert.include(
            (yield* service
              .defer(scope, { ...deferred, what: `Invented ${ask}`, ask, onDue })
              .pipe(Effect.flip)).message,
            refusal,
          );
        assert.strictEqual(
          (yield* service
            .defer(scope, { ...deferred, itemId: first.itemId, what: "Different" })
            .pipe(Effect.flip)).reason,
          "not_allowed",
        );
        assert.strictEqual(
          (yield* service
            .defer(scope, { ...deferred, chatId: KinChatId.make("other-chat") })
            .pipe(Effect.flip)).reason,
          "not_found",
        );
        for (const due of ["bad", "2026-02-30", "2026-11-13T09:00:00", "1969-12-31", "0000-01-01"])
          assert.strictEqual(
            (yield* decodeDefer({ ...deferred, due }).pipe(Effect.result))._tag,
            "Failure",
          );
        const scheduleInput = {
          what: "Summarise the open PRs",
          at: "08:00",
          days: [5, 1, 1],
          chatId: chat.chatId,
          sourceEventId: "fixture-event",
        } as const;
        // A teammate's message in the batch makes the turn shared: no notes, reminders or
        // scheduled tasks, even cited from the owner's own message in the same batch.
        yield* sql`UPDATE kin_chat_members SET left_at = NULL WHERE member_id = 'fixture-member-membership'`;
        yield* sql`UPDATE kin_events SET state = 'claimed', wakeup_id = 'fixture-wakeup' WHERE event_id = 'member-event'`;
        const ownersRefused = Effect.gen(function* () {
          for (const refused of [
            service.defer(scope, { ...deferred, what: "Member maintenance" }),
            service.defer(scope, {
              ...deferred,
              what: "Member maintenance",
              sourceEventId: "member-event",
            }),
            service.schedule(scope, scheduleInput),
            service.cancel(scope, { itemId: first.itemId, sourceEventId: "fixture-event" }),
            service
              .label(scope, {
                itemIds: [KinMemoryItemId.make("private-item")],
                sensitive: false,
                sourceEventId: "fixture-event",
              })
              .pipe(Effect.asVoid),
            service
              .label(scope, {
                itemIds: [KinMemoryItemId.make("team-item")],
                sensitive: true,
                sourceEventId: "fixture-event",
              })
              .pipe(Effect.asVoid),
          ])
            assert.strictEqual((yield* refused.pipe(Effect.flip)).message, SHARED_REFUSAL);
        });
        // Of memory it sees only what the team can know: what is the owner's alone, and what
        // nobody has labelled, is not in the results, not counted, and reads as not found.
        const teamReads = Effect.gen(function* () {
          yield* ownersRefused;
          assert.deepStrictEqual(yield* claims, ["team-item"]);
          assert.lengthOf(yield* service.search(scope, { kind: "claim", limit: 1 }), 1);
          for (const id of ["private-item", "a-item"])
            assert.strictEqual(
              (yield* service.read(scope, { id: KinMemoryItemId.make(id) }).pipe(Effect.flip))
                .reason,
              "not_found",
            );
          // Only its shared projection: no path, provenance or other front matter.
          const teamRead = yield* service.read(scope, { id: KinMemoryItemId.make("team-item") });
          assert.isFalse("head" in teamRead);
          assert.strictEqual("item" in teamRead ? teamRead.item.id : undefined, "team-item");
          assert.notInclude(JSON.stringify(teamRead), "claims/team.md");
        });
        yield* teamReads;
        const sharedRead = yield* server
          .callTool({ name: "memory_read", arguments: { id: "a-item" } })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(KinIdentity, identity),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        assert.isTrue(sharedRead.isError);
        assert.notInclude(JSON.stringify(sharedRead), "Invented");
        assert.lengthOf(
          yield* sql`SELECT 1 FROM kin_memory_reads WHERE org_id = ${orgId} AND item_id = 'private-item'`,
          0,
        );
        // The teammate leaving, and its message leaving the batch, doesn't make it owner-only.
        yield* sql`UPDATE kin_chat_members SET left_at = '2026-11-08T00:00:00.000Z' WHERE member_id = 'fixture-member-membership'`;
        yield* sql`UPDATE kin_events SET state = 'queued', wakeup_id = NULL WHERE event_id = 'member-event'`;
        yield* teamReads;
        // A turn a join aborted reads and writes nothing at all.
        yield* sql`UPDATE kin_wakeups SET shared_since = NULL, aborted_at = 1 WHERE wakeup_id = 'fixture-wakeup'`;
        yield* ownersRefused;
        for (const refused of [
          service.search(scope, { kind: "claim" }),
          service.read(scope, { id: KinMemoryItemId.make("team-item") }),
          service.write(scope, input),
          service.journal(scope, { saw: ["Invented teammate request"], did: [] }),
        ])
          assert.strictEqual((yield* refused.pipe(Effect.flip)).message, SHARED_REFUSAL);
        // Go on as a turn the owner alone reads from the start.
        yield* sql`UPDATE kin_wakeups SET aborted_at = NULL WHERE wakeup_id = 'fixture-wakeup'`;
        assert.deepStrictEqual(yield* claims, [
          "a-item",
          "private-item",
          "spare-item",
          "team-item",
        ]);
        // The server labels money and access sensitive whatever the lead said, and never stores
        // an actual secret.
        const noted = (id: string, body: string) => ({
          ...quoted,
          item: { ...input.item, id: KinMemoryItemId.make(id), title: `Invented ${id}`, body },
        });
        yield* service.write(scope, noted("amount-claim", "Invented retainer is $4,000 a month"));
        const linked = (id: string, body: string, links: ReadonlyArray<string>) => {
          const write = noted(id, body);
          return { ...write, item: { ...write.item, links } };
        };
        yield* service.write(
          scope,
          linked("vault-claim", "The deploy key is in the vault under invented/deploy", [
            "topic:launch",
          ]),
        );
        // A second thing said about one subject: the refusal lists what is there and the moves.
        const status = linked("status-claim", "Invented launch is on track", [
          "topic:launch",
          "topic:plan",
        ]);
        assert.strictEqual(
          (yield* service.write(scope, status).pipe(Effect.flip)).message,
          'Open items of the same kind share a link with it: vault-claim "Invented vault-claim". If it says the same, there is nothing to save; if it replaces one, supersede that id; if it is a different matter, send the same write again with besides: ["vault-claim"].',
        );
        assert.strictEqual(
          (yield* service
            .write(scope, { ...status, besides: [KinMemoryItemId.make("a-item")] })
            .pipe(Effect.flip)).message,
          "Memory write refused: besides names only open items of the same kind that share a link with it.",
        );
        // A writer refusal the lead passes on says first that nothing was saved, and why.
        assert.strictEqual(
          (yield* service
            .write(scope, {
              ...status,
              op: "supersede",
              supersedes: KinMemoryItemId.make("no-such-item"),
            })
            .pipe(Effect.flip)).message,
          "Not saved: the item it would replace is closed, of another kind or came from somewhere else, so that item still stands. Update it instead, or save this as a new item; then your reply says the old one still stands beside it.",
        );
        assert.strictEqual(
          (yield* service
            .write(scope, {
              ...quoted,
              item: { ...quoted.item, id: KinMemoryItemId.make("a-item"), sensitive: true },
            })
            .pipe(Effect.flip)).message,
          "Memory item a-item already exists. Update it, or leave out `id` to make a new item.",
        );
        assert.deepStrictEqual(
          yield* service.write(scope, {
            ...status,
            besides: [KinMemoryItemId.make("vault-claim")],
          }),
          { itemId: "status-claim" },
        );
        // A turn that was shown something sensitive writes for the owner alone, whatever it says.
        yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
          VALUES (${orgId}, 'fixture-wakeup', 0)`;
        yield* service.write(scope, noted("marked-claim", "Invented launch moved a week"));
        yield* sql`DELETE FROM kin_wakeup_sensitive_reads WHERE wakeup_id = 'fixture-wakeup'`;
        assert.deepStrictEqual(
          yield* sql`SELECT item_id FROM kin_memory_labels WHERE org_id = ${orgId}
            AND item_id IN ('marked-claim', 'status-claim') AND shared_content IS NOT NULL`,
          [{ item_id: "status-claim" }],
        );
        // Not the owner's word: written from a routine, "the team can know it" is only a
        // suggestion the owner is asked about, and the team doesn't know it meanwhile.
        yield* service.write(scope, {
          ...noted("routine-claim", "Invented routine finding"),
          quote: undefined,
          sourceEventId: "routine-event",
        });

        const secret = yield* service
          .write(scope, noted("secret-claim", `The deploy token is ghp_${"a1B2".repeat(9)}`))
          .pipe(Effect.flip);
        assert.include(secret.message, "Save where it is kept instead");
        // A follow-up is a reminder, not memory: refused before anything is staged.
        const followUp = yield* service
          .write(
            scope,
            noted(
              "pause-claim",
              "Get back to the owner after the 60-second pause, and recheck GitHub access.",
            ),
          )
          .pipe(Effect.flip);
        assert.include(followUp.message, "kin_defer");
        assert.include(
          yield* service.read(scope, { id: KinMemoryItemId.make("pause-claim") }).pipe(Effect.flip),
          { reason: "not_found" },
        );
        // Letting the team know something is the owner's call: only their own message does it.
        const share = {
          itemIds: [KinMemoryItemId.make("private-item")],
          sensitive: false,
          sourceEventId: "routine-event",
        };
        assert.include(
          (yield* service.label(scope, share).pipe(Effect.flip)).message,
          "Only the owner's own message",
        );
        assert.strictEqual(
          (yield* service
            .label(scope, {
              ...share,
              itemIds: [KinMemoryItemId.make("spare-item"), KinMemoryItemId.make("no-such-item")],
              sourceEventId: "fixture-event",
            })
            .pipe(Effect.flip)).reason,
          "not_found",
        );
        // "Yes, the team can know those": several at once, by the owner's own message, each
        // waiting for his yes in Memory.
        assert.deepStrictEqual(
          yield* service.label(scope, {
            ...share,
            itemIds: [KinMemoryItemId.make("private-item"), KinMemoryItemId.make("spare-item")],
            sourceEventId: "fixture-event",
          }),
          {
            itemIds: [KinMemoryItemId.make("private-item"), KinMemoryItemId.make("spare-item")],
            note: Lead.AWAITING_OWNER,
          },
        );
        assert.deepStrictEqual(
          yield* sql`SELECT item_id, shared_content IS NULL AS unshared,
              suggested_content IS NOT NULL AS suggested
            FROM kin_memory_labels WHERE org_id = ${orgId}
              AND item_id IN ('private-item', 'spare-item') ORDER BY item_id`,
          [
            { item_id: "private-item", unshared: 1, suggested: 1 },
            { item_id: "spare-item", unshared: 1, suggested: 1 },
          ],
        );
        // Keeping something back needs no such message, and holds before the turn commits.
        yield* service.label(scope, {
          itemIds: [KinMemoryItemId.make("team-item")],
          sensitive: true,
          sourceEventId: "routine-event",
        });
        assert.deepStrictEqual(
          yield* sql`SELECT item_id FROM kin_memory_labels WHERE org_id = ${orgId} AND held_at IS NOT NULL`,
          [{ item_id: "team-item" }],
        );
        // A copy Kin passed on (`origin`), as a teammate's routed request is after they are made
        // a co-owner, is no word of theirs here: it sets nothing up until they say it here.
        const copied = (origin: string | null) =>
          sql`UPDATE kin_messages SET origin_json = ${origin} WHERE org_id = ${orgId}
            AND message_id = (SELECT json_extract(json, '$.messageId') FROM kin_events
              WHERE org_id = ${orgId} AND event_id = 'fixture-event')`;
        yield* copied(
          JSON.stringify({ agentId: "chief", chatId: "first-chat", messageId: "first" }),
        );
        assert.include(
          (yield* Effect.flip(service.schedule(scope, scheduleInput))).message,
          "Only the owner's own message can set up a scheduled task",
        );
        yield* copied(null);
        // Nor is what the owner's coding agent sent through its key: an item citing it is
        // outside text, never owner trust.
        const fixtureMessage = sql`(SELECT json_extract(json, '$.messageId') FROM kin_events
          WHERE org_id = ${orgId} AND event_id = 'fixture-event')`;
        const [sent] = yield* sql<{ clientId: string | null }>`SELECT client_message_id AS
            "clientId" FROM kin_messages WHERE org_id = ${orgId} AND message_id = ${fixtureMessage}`;
        const keySent = (clientId: string | null) =>
          sql`UPDATE kin_messages SET client_message_id = ${clientId} WHERE org_id = ${orgId}
            AND message_id = ${fixtureMessage}`;
        yield* keySent(`${KEY_SENT_STORED}session:request`);
        const keyed = (yield* (yield* Writer.MemoryWriterAuthority).resolve(
          orgId,
          "fixture-wakeup",
        )).sources.get("fixture-event");
        assert.strictEqual(keyed?.trust, "external");
        yield* keySent(sent!.clientId);
        // A feed of watched numbers changes only through numbers_watch, and its ids are its own.
        yield* sql`INSERT INTO kin_profile_changes (org_id, change_id, agent_id, wakeup_id,
            patch_json, base_rev, widget_id, proposed_at, applied_at)
          VALUES (${orgId}, 'nw_feed', 'chief', 'earlier', ${JSON.stringify({
            numbers: [],
            feed: { source: "Invented analytics", every: "day", at: "08:00" },
            base: "invented",
          })}, 0, NULL, 0, 0)`;
        yield* sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
            source_event, said_by, audience, content_sha256, inbox_thread_id, created_at,
            updated_at)
          VALUES ('task-feed', ${orgId}, 'feed-invented', 'chief', 'first-chat',
            'kin-numbers:nw_feed', 'fixture-member', 'owner_only', 'hash', 'inbox', 0, 0)`;
        assert.strictEqual(
          (yield* Effect.flip(
            service.schedule(scope, {
              ...scheduleInput,
              replaces: KinMemoryItemId.make("feed-invented"),
            }),
          )).message,
          "That schedule fetches watched numbers. Change it with numbers_watch, or archive the number to stop it.",
        );
        assert.include(
          (yield* Effect.flip(
            service.schedule(scope, {
              ...scheduleInput,
              itemId: KinMemoryItemId.make("feed-mine"),
            }),
          )).message,
          "That id is a feed's.",
        );
        const outsideTurn = { ...fixtureTurn, agentId };
        const setOwnerWords = (body: string) =>
          sql`UPDATE kin_messages SET body = ${body} WHERE org_id = ${orgId}
            AND message_id = ${fixtureMessage}`;
        const mail = { k: "mail", from: "arjun@junipercold.example" } as const;
        const dailyInput = {
          ...scheduleInput,
          what: "Check the inbox and flag what needs the owner.",
          at: "09:00",
          days: [0, 1, 2, 3, 4, 5, 6],
          checkIn: true,
        } as const;
        const [daily] = yield* Effect.forEach(
          [
            "Check my inbox every morning at 9 and tell me what needs me.",
            "Überprüfe jeden Morgen um 9 Uhr meinen Posteingang.",
            "हर सुबह नौ बजे मेरा इनबॉक्स देखो।",
          ] as const,
          Effect.fnUntraced(function* (body) {
            yield* setOwnerWords(body);
            const request = { ...dailyInput, title: body };
            const made = yield* service.schedule(scope, request);
            assert.deepInclude(nativeSaves.pop(), { scheduleId: made.itemId, checkIn: true });
            yield* markOutside(outsideTurn, "invented-mail", [mail]);
            expect
              .soft(yield* outsideToolAllowed(outsideTurn, "kin_schedule", request), body)
              .toBe(false);
            yield* sql`DELETE FROM kin_wakeup_outside_reads WHERE wakeup_id = 'fixture-wakeup'`;
            return made;
          }),
        );
        yield* markOutside(outsideTurn, "invented-mail", [mail]);
        assert.strictEqual(yield* madeUnder(daily.itemId), "");

        const native = (itemId: string, source: string) =>
          sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
              source_event, said_by, audience, content_sha256, inbox_thread_id, created_at, updated_at)
            VALUES (${KinSchedules.scheduleTaskId(orgId, itemId)}, ${orgId}, ${itemId}, ${agentId},
              ${chat.chatId}, ${source}, ${person!.personId}, 'owner_only', 'hash', 'inbox', 0, 0)`;
        const cancelling = (itemId: KinMemoryItemId) => ({
          itemId,
          sourceEventId: "fixture-event",
        });
        const olderRoutine = KinMemoryItemId.make("older-routine");
        yield* native(olderRoutine, "fixture-event");
        const oldCancel = yield* service
          .cancel(scope, cancelling(olderRoutine))
          .pipe(Effect.result);
        expect
          .soft(
            oldCancel._tag === "Failure" ? oldCancel.failure.message : oldCancel.success.outcome,
          )
          .toContain("Offer it to the owner with kin_ask");
        const oldReplace = yield* service
          .defer(scope, {
            ...deferred,
            what: "Take another look",
            replaces: olderRoutine,
          })
          .pipe(Effect.result);
        expect
          .soft(
            oldReplace._tag === "Failure"
              ? oldReplace.failure.message
              : oldReplace.success.scheduled,
          )
          .toContain("Offer it to the owner with kin_ask");
        expect
          .soft((yield* KinSchedules.readSchedule(sql, orgId, olderRoutine))?.deletedAt)
          .toBeNull();
        yield* sql`DELETE FROM kin_schedules WHERE org_id = ${orgId} AND schedule_id = ${olderRoutine}`;
        if (nativeCancels.at(-1) === olderRoutine) nativeCancels.pop();
        const ownCancel = yield* service.cancel(scope, cancelling(daily.itemId));
        assert.strictEqual(ownCancel.outcome, "stopped");
        assert.strictEqual(nativeCancels.pop(), daily.itemId);

        const pendingInput = {
          ...deferred,
          what: "Recheck the daily mail",
          onDue: "remind",
        } as const;
        const pending = yield* service.defer(scope, pendingInput);
        const pendingCancel = yield* service
          .cancel(scope, cancelling(pending.itemId))
          .pipe(Effect.result);
        expect
          .soft(
            pendingCancel._tag === "Success"
              ? pendingCancel.success.outcome
              : pendingCancel.failure.message,
          )
          .toBe("stopped");

        expect
          .soft((yield* service.defer(scope, pendingInput).pipe(Effect.result))._tag)
          .toBe("Failure");

        const checkIn = {
          ...routineEvent,
          _tag: "pulse",
          checkIn: {
            scheduleId: daily.itemId,
            title: "Inbox check",
            what: "Check the inbox.",
            slot: "morning",
          },
          factKeys: [],
        };
        yield* sql`UPDATE kin_events SET tag = 'pulse', json = ${JSON.stringify(checkIn)}
          WHERE event_id = 'routine-event'`;
        yield* sql`UPDATE kin_events SET wakeup_id = NULL WHERE event_id = 'fixture-event'`;
        const later = yield* service.defer(scope, {
          ...deferred,
          what: "Look again at 3",
          onDue: "start",
          sourceEventId: "routine-event",
        });
        assert.equal(later.scheduled, "start");
        assert.deepEqual(stampReads((yield* madeUnder(later.itemId)) ?? ""), [mail]);
        expect
          .soft(
            yield* outsideToolAllowed(outsideTurn, "kin_schedule", {
              ...scheduleInput,
              sourceEventId: "routine-event",
            }),
          )
          .toBe(false);
        yield* sql`UPDATE kin_events SET tag = 'routine', json = ${JSON.stringify(routineEvent)}
          WHERE event_id = 'routine-event'`;
        yield* sql`UPDATE kin_events SET wakeup_id = 'fixture-wakeup' WHERE event_id = 'fixture-event'`;
        yield* setOwnerWords(message.body);
        yield* sql`DELETE FROM kin_wakeup_outside_reads WHERE wakeup_id = 'fixture-wakeup'`;

        // The owner's own time, as he said it, is kept; the native task runs it on the host's clock.
        const scheduled = yield* Effect.gen(function* () {
          using _host = vi.spyOn(KinSchedules, "hostTimeZone").mockReturnValue("Asia/Tokyo");
          yield* sql`UPDATE kin_trigger_settings SET time_zone = 'Asia/Kolkata' WHERE org_id = ${orgId}`;
          const made = yield* service.schedule(scope, scheduleInput);
          yield* sql`UPDATE kin_trigger_settings SET time_zone = 'UTC' WHERE org_id = ${orgId}`;
          return made;
        });
        yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json,
            project_id, workspace_strategy_json, model_selection_json, runtime_mode,
            interaction_mode, created_by, creation_source, created_at, updated_at,
            last_run_status, run_count)
          VALUES (${KinSchedules.scheduleTaskId(orgId, scheduled.itemId)}, 'Summarise the open PRs',
            'Summarise the open PRs', 1, '{"type":"fixed_time","timeOfDay":"08:00"}', 'project',
            '{}', '{}', 'approval-required', 'plan', 'system', 'server', '2026-11-08T00:00:00.000Z',
            '2026-11-08T00:00:00.000Z', 'never', 0)`;
        // kin_cancel removes a native schedule through the same owner-only gate, by the title its
        // task had before the cancel removed it.
        const scheduleCancelled = {
          itemId: scheduled.itemId,
          outcome: "stopped",
          title: "Summarise the open PRs",
          note: "Stopped: no further runs. A run already started isn't recalled.",
        } as const;
        assert.deepStrictEqual(
          yield* service.cancel(scope, {
            itemId: scheduled.itemId,
            sourceEventId: "fixture-event",
          }),
          scheduleCancelled,
        );
        // kin_defer can turn a native schedule into a one-off: the schedule goes once it is staged.
        const recurring = yield* service.schedule(scope, {
          ...scheduleInput,
          what: "Summarise the stale branches",
        });
        const oneOff = { ...deferred, what: "Invented one-off", replaces: recurring.itemId };
        const fromSchedule = yield* service.defer(scope, oneOff);
        assert.deepStrictEqual(yield* service.defer(scope, oneOff), fromSchedule);
        // Still the same once Kin's tick has removed the cancelled schedule's row.
        yield* sql`DELETE FROM kin_schedules WHERE schedule_id = ${recurring.itemId}`;
        assert.deepStrictEqual(yield* service.defer(scope, oneOff), fromSchedule);
        yield* service.journal(scope, {
          saw: ["Invented request"],
          did: ["Wrote memory"],
          skipped: ["No external work"],
        });
        const committed = yield* (yield* Writer.MemoryWriter).commitWakeup(
          orgId,
          "fixture-wakeup",
          "completed",
        );
        yield* published(committed.commit);
        const closed = yield* git(remote, ["show", `${committed.commit}:deferrals/close-me.md`]);
        assert.include(closed, "status: done");
        assert.include(closed, "source_event: original-event");
        assert.include(closed, "chat: stored-chat");
        assert.include(closed, "what: Original task");
        assert.include(
          yield* git(remote, ["show", `${committed.commit}:deferrals/cancel-me.md`]),
          "status: cancelled",
        );
        assert.include(
          yield* git(remote, ["show", `${committed.commit}:deferrals/invalidate-me.md`]),
          "invalid_at: 2026-11-08T00:00:00.000Z",
        );
        const files = yield* git(remote, ["ls-tree", "-r", "--name-only", committed.commit]);
        assert.include(files, `deferrals/${first.itemId}.md`);
        assert.include(
          yield* git(remote, ["show", `${committed.commit}:deferrals/${asked.itemId}.md`]),
          "owner: fixture-member",
        );
        assert.notInclude(files, `deferrals/${pending.itemId}.md`);
        const content = yield* git(remote, [
          "show",
          `${committed.commit}:deferrals/${first.itemId}.md`,
        ]);
        assert.include(content, "what: Invented maintenance");
        assert.include(content, "trust: owner");
        assert.include(content, `chat: ${chat.chatId}`);
        assert.include(content, "source_event: fixture-event");
        assert.include(
          yield* git(remote, ["show", `${committed.commit}:claims/new-claim.md`]),
          "quote: The demo client wants every report as a PDF",
        );
        // A schedule is a native task with its Kin row now; memory keeps only its cancel's receipt.
        const receipt = yield* git(remote, [
          "show",
          `${committed.commit}:deferrals/${scheduled.itemId}.md`,
        ]);
        assert.include(receipt, "status: cancelled");
        assert.notInclude(receipt, "every:");
        assert.deepInclude(nativeSaves[0], {
          scheduleId: scheduled.itemId,
          existing: false,
          prompt: "Summarise the open PRs",
          every: { at: "11:30", days: [1, 5] },
          ownerTime: { at: "08:00", days: [1, 5] },
          sourceEvent: "fixture-event",
        });
        assert.deepStrictEqual(nativeCancels, [scheduled.itemId, recurring.itemId]);
        assert.include(files, `deferrals/${fromSchedule.itemId}.md`);
        const saved = (id: string) => git(remote, ["show", `${committed.commit}:claims/${id}.md`]);
        const metadata = (id: string) =>
          saved(id).pipe(
            Effect.flatMap((content) => parseFrontMatter(orgId, `claims/${id}.md`, content)),
            Effect.map(({ frontMatter }) => frontMatter),
          );
        const explicit = yield* metadata("new-claim");
        assert.strictEqual(explicit.sender_mail_voice, false);
        const voice = yield* metadata("rhea-mail-closing");
        assert.strictEqual(voice.sender_mail_voice, true);
        assert.strictEqual(voice.said_by, explicit.said_by);
        assert.match(explicit.source, /^kin:chat:/);
        assert.notStrictEqual(explicit.said_by, "forged");
        for (const head of [yield* metadata("invented-claim"), explicit]) {
          assert.include(head, {
            recorded_at: "2026-11-08T00:00:00.000Z",
            valid_from: "2026-11-08T00:00:00.000Z",
            invalid_at: null,
            superseded_by: null,
            source: explicit.source,
            said_by: explicit.said_by,
          });
          assert.strictEqual(head.source_event, "fixture-event");
          assert.deepStrictEqual(head.links, []);
        }
        assert.include(yield* saved("amount-claim"), "sensitive: true");
        assert.include(yield* saved("vault-claim"), "sensitive: true");
        assert.include(yield* saved("status-claim"), "sensitive: false");
        assert.include(yield* saved("marked-claim"), "sensitive: true");
        assert.notInclude(files, "claims/secret-claim.md");
        assert.include(
          yield* git(remote, ["show", `${committed.commit}:claims/team.md`]),
          "sensitive: true",
        );
        const shared = yield* git(remote, ["show", `${committed.commit}:claims/private.md`]);
        assert.include(shared, "sensitive: false");
        assert.match(shared, new RegExp(`shared_by:\\n\\s+person: ${person!.personId}\\n\\s+at: `));
        const journal = yield* git(remote, ["show", `${committed.commit}:journal/2026/11-08.md`]);
        assert.include(journal, "Saw: Invented request");
        const writerService = yield* Writer.MemoryWriter;
        // F08: after the commit, a late journal line from the bridge is no restart, even when
        // the branch it would check no longer shows the commit.
        yield* sql`UPDATE kin_leads SET level = 'L0' WHERE agent_id = ${agentId}`;
        yield* sql`INSERT INTO kin_chat_levels (org_id, agent_id, chat_id, level, level_since) VALUES (${orgId}, ${agentId}, ${chat.chatId}, 'L0', 0)`;
        yield* writerService.appendJournal(orgId, "fixture-wakeup", ["Note: Done."]);
        assert.isFalse(notices.some((notice) => notice.includes("lost on restart")));
        yield* sql`DELETE FROM kin_chat_levels WHERE org_id = ${orgId} AND chat_id = ${chat.chatId}`;
        yield* sql`UPDATE kin_leads SET level = 'L1' WHERE agent_id = ${agentId}`;
        yield* writerService.discard(orgId, "fixture-wakeup");
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'fixture-wakeup'`;
        // A turn that only set up a schedule or posted a review saved it at once: its end is no restart.
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'schedule-wakeup', org_id, agent_id, thread_id, run_id, model, started_at, 'running', event_ids, audience FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash) VALUES (${orgId}, 'schedule-wakeup', 'schedule:sch-fixture', 'fixture-hash'), (${orgId}, 'schedule-wakeup', 'github-review:evt-fixture', 'posting'), (${orgId}, 'schedule-wakeup', 'setup:sch-fixture', 'schedule')`;
        yield* writerService.commitWakeup(orgId, "schedule-wakeup", "completed");
        assert.isFalse(notices.some((notice) => notice.includes("lost on restart")));
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'schedule-wakeup'`;
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'restart-wakeup', org_id, agent_id, thread_id, run_id, model, started_at, 'running', event_ids, audience FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        yield* sql`UPDATE kin_events SET wakeup_id = 'restart-wakeup' WHERE wakeup_id = 'fixture-wakeup'`;
        yield* writerService.stage(orgId, "restart-wakeup", {
          path: "claims/lost-claim.md",
          content: fixtureItem({
            id: "lost-claim",
            kind: "claim",
            due: null,
            quote: "every report as a PDF",
          }),
          sourceEventId: "fixture-event",
        });
        yield* writerService.appendJournal(orgId, "restart-wakeup", ["Summary: Lost summary"]);
        yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash) VALUES (${orgId}, 'restart-wakeup', 'end', 'fixture-hash')`;
        yield* writerService.discard(orgId, "restart-wakeup");
        const recovered = yield* writerService.commitWakeup(orgId, "restart-wakeup", "failed");
        yield* published(recovered.commit);
        assert.notInclude(
          yield* git(remote, ["ls-tree", "-r", "--name-only", recovered.commit]),
          "lost-claim",
        );
        assert.isTrue(notices.some((notice) => notice.includes("lost on restart")));
        assert.include(
          yield* git(remote, ["show", `${recovered.commit}:journal/2026/11-08.md`]),
          Writer.RESTART_JOURNAL_LINE,
        );
        assert.notInclude(
          yield* git(remoteB, ["ls-tree", "-r", "--name-only", "main"]),
          "new-claim",
        );
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`ALTER TABLE kin_events RENAME TO kin_events_saved`;
            const unavailable = yield* (yield* Writer.MemoryWriterAuthority)
              .resolve(orgId, "restart-wakeup")
              .pipe(Effect.flip);
            assert.strictEqual(unavailable._tag, "PersistenceSqlError");
            yield* sql`ALTER TABLE kin_events_saved RENAME TO kin_events`;
          }),
        );

        // In a chat at L0 the lead writes and reads its shadow branch, and its deferral arms from
        // there. The owner's DM works at L2 from creation, so the owner lowered it here.
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'restart-wakeup'`;
        // QA Q1: a teammate's turn that staged nothing is no restart.
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'shared-wakeup', org_id, agent_id, thread_id, run_id, model, started_at, 'running', '[]', 'shared' FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        const noticesBefore = notices.length;
        assert.isFalse(yield* writerService.staged(orgId, "shared-wakeup"));
        assert.strictEqual(notices.length, noticesBefore);
        yield* writerService.discard(orgId, "shared-wakeup");
        yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash) VALUES (${orgId}, 'shared-wakeup', 'item:team-claim', 'fixture-hash')`;
        assert.isTrue(yield* writerService.staged(orgId, "shared-wakeup"));
        assert.strictEqual(notices.length, noticesBefore + 1);
        yield* writerService.discard(orgId, "shared-wakeup");
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'shared-wakeup'`;
        // A turn this server began has lived through no restart: its tool calls with nothing
        // staged are no loss to tell the owner of (C13).
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'fresh-wakeup', org_id, agent_id, thread_id, run_id, model, 8640000000000000, 'running', '[]', 'shared' FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash) VALUES (${orgId}, 'fresh-wakeup', 'item:team-claim', 'fixture-hash')`;
        assert.isFalse(yield* writerService.staged(orgId, "fresh-wakeup"));
        assert.strictEqual(notices.length, noticesBefore + 1);
        yield* writerService.discard(orgId, "fresh-wakeup");
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'fresh-wakeup'`;
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:fixture-wakeup"),
          threadId,
          runId: run.id,
        });
        const shadowRun = yield* startWakeupRun(threadId, "shadow-wakeup");
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'shadow-wakeup', org_id, agent_id, thread_id, ${shadowRun.id}, model, started_at, 'running', event_ids, audience FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        yield* sql`UPDATE kin_events SET wakeup_id = 'shadow-wakeup' WHERE wakeup_id = 'restart-wakeup'`;
        yield* sql`UPDATE kin_leads SET level = 'L0' WHERE agent_id = ${agentId}`;
        yield* sql`INSERT INTO kin_chat_levels (org_id, agent_id, chat_id, level, level_since) VALUES (${orgId}, ${agentId}, ${chat.chatId}, 'L0', 0)`;
        const reminder = yield* service.defer(scope, {
          ...deferred,
          what: "Invented stretch",
          due: "2026-11-09T21:39:12+05:30",
          onDue: "remind",
        });
        const shadowCommit = yield* writerService.commitWakeup(orgId, "shadow-wakeup", "completed");
        yield* published(shadowCommit.commit);
        const shadow = `kin/shadow/${agentId}`;
        assert.strictEqual(yield* git(remote, ["rev-parse", shadow]), shadowCommit.commit);
        assert.notInclude(
          yield* git(remote, ["ls-tree", "-r", "--name-only", "main"]),
          reminder.itemId,
        );
        const openDeferrals = (status: "open" | "done") =>
          service
            .search(scope, { kind: "deferral", status })
            .pipe(Effect.map((items) => items.map((item) => item.id)));
        assert.include(yield* openDeferrals("open"), reminder.itemId);
        assert.strictEqual(
          whole(yield* service.read(scope, { id: reminder.itemId })).head.title,
          "Invented stretch",
        );
        // What a tap did to its run is what the lead reads: moved to Monday, or cancelled.
        const runOf = (set: string) =>
          sql.unsafe(`UPDATE kin_deferral_runs SET ${set} WHERE org_id = ? AND item_id = ?`, [
            orgId,
            reminder.itemId,
          ]);
        const memoryDue = Date.parse("2026-11-09T16:09:12Z");
        const monday = Date.parse("2026-11-16T03:30:00.000Z");
        yield* runOf(
          `due_at = ${monday}, snapshot_json = json_set(snapshot_json, '$.movedFrom', ${memoryDue})`,
        );
        const found = (yield* service.search(scope, { kind: "deferral", status: "open" })).find(
          (item) => item.id === reminder.itemId,
        );
        assert.strictEqual(
          found !== undefined && "due" in found ? found.due : undefined,
          "2026-11-16T03:30:00.000Z",
        );
        yield* runOf(`state = 'undone'`);
        assert.notInclude(yield* openDeferrals("open"), reminder.itemId);
        assert.strictEqual(
          whole(yield* service.read(scope, { id: reminder.itemId })).head.status,
          "cancelled",
        );
        yield* runOf(
          `state = 'armed', due_at = ${memoryDue}, snapshot_json = json_remove(snapshot_json, '$.movedFrom')`,
        );
        // The owner's words show only while he can open the message they came from.
        const quotesShown = Effect.gen(function* () {
          const read = whole(yield* service.read(scope, { id: KinMemoryItemId.make("new-claim") }));
          // And in the files the lead greps, its checkout.
          const { read: checkout } = yield* memory.prepareWakeup(orgId, "shadow-wakeup", {
            lead: agentId,
          });
          const file = yield* fs.readFileString(`${checkout}/claims/new-claim.md`);
          return [
            read.head.quote,
            file.includes(`quote: ${quoted.quote}`),
            file.includes("Invented"),
          ];
        });
        assert.deepStrictEqual(yield* quotesShown, [quoted.quote, true, true]);
        yield* sql`UPDATE kin_messages SET status = 'deleted' WHERE message_id = ${message.messageId}`;
        assert.deepStrictEqual(yield* quotesShown, [undefined, false, true]);
        yield* sql`UPDATE kin_messages SET status = 'posted' WHERE message_id = ${message.messageId}`;
        const armed = () =>
          sql<{ nextRunAt: number | null }>`SELECT next_run_at AS "nextRunAt" FROM kin_triggers
            WHERE org_id = ${orgId} AND trigger_id = ${`deferral:${reminder.itemId}:due`}`;
        assert.deepStrictEqual(yield* armed(), [{ nextRunAt: Date.parse("2026-11-09T16:09:12Z") }]);
        // Back at the DM's L2 the same L0 lead reads the default branch; the reminder stays armed
        // until Keep or Start clean.
        yield* sql`DELETE FROM kin_chat_levels WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
        assert.notInclude(yield* openDeferrals("open"), reminder.itemId);
        assert.deepStrictEqual(yield* armed(), [{ nextRunAt: Date.parse("2026-11-09T16:09:12Z") }]);

        // The lead that set a reminder replaces it at once; another lead's item is refused.
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'shadow-wakeup'`;
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:shadow-wakeup"),
          threadId,
          runId: shadowRun.id,
        });
        const cancelRun = yield* startWakeupRun(threadId, "cancel-wakeup");
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'cancel-wakeup', org_id, agent_id, thread_id, ${cancelRun.id}, model, started_at, 'running', event_ids, audience FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        yield* sql`UPDATE kin_events SET wakeup_id = 'cancel-wakeup' WHERE wakeup_id = 'shadow-wakeup'`;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES ('other-lead', ${orgId}, 'Other Lead', 'lead', ${person!.personId}, '2026-11-08T00:00:00.000Z')`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id) VALUES ('other-lead', ${orgId}, 'Other Lead', 'L2', 0, 'other-lead-thread', '{}', '[]', ${chat.chatId})`;
        yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state) VALUES ('original-event', ${orgId}, 'other-lead', 'chat.message', 'P0', ${JSON.stringify({ ...event, eventId: "original-event", agentId: "other-lead" })}, 0, 0, 'done')`;
        const foreign = yield* service
          .cancel(scope, {
            itemId: KinMemoryItemId.make("foreign-me"),
            sourceEventId: "fixture-event",
          })
          .pipe(Effect.flip);
        assert.strictEqual(foreign.reason, "not_allowed");
        assert.include(foreign.message, "Only the agent that set it up");
        const foreignTrigger = yield* sql<{ enabled: number }>`SELECT enabled FROM kin_triggers
          WHERE org_id = ${orgId} AND trigger_id = 'deferral:foreign-me:due'`;
        assert.deepStrictEqual(foreignTrigger, [{ enabled: 1 }]);
        const corrected = yield* decodeDefer({
          ...deferred,
          what: "Invented stretch, corrected",
          due: "2026-11-09T21:40:12+05:30",
          onDue: "remind",
          replaces: reminder.itemId,
        });
        // A join that aborts the turn after its gate still stops the replace inside its write.
        beforeRead.effect = sql`UPDATE kin_wakeups SET aborted_at = 1, shared_since = 1
          WHERE wakeup_id = 'cancel-wakeup'`.pipe(Effect.orDie, Effect.asVoid);
        assert.strictEqual(
          (yield* service.defer(scope, corrected).pipe(Effect.flip)).message,
          SHARED_REFUSAL,
        );
        assert.deepStrictEqual(yield* armed(), [{ nextRunAt: Date.parse("2026-11-09T16:09:12Z") }]);
        beforeRead.effect = Effect.void;
        yield* sql`UPDATE kin_wakeups SET aborted_at = NULL, shared_since = NULL
          WHERE wakeup_id = 'cancel-wakeup'`;
        const replacement = yield* service.defer(scope, corrected);
        assert.deepStrictEqual(yield* service.defer(scope, corrected), replacement);
        // Stopped before the commit, so the wrong time can't fire meanwhile.
        assert.deepStrictEqual(yield* armed(), [{ nextRunAt: null }]);
        const stopped = yield* sql<{ state: string }>`SELECT state FROM kin_deferral_runs
          WHERE org_id = ${orgId} AND item_id = ${reminder.itemId}`;
        assert.deepStrictEqual(stopped, [{ state: "undone" }]);
        // Cancelling it again is the same staged change, not a conflict.
        yield* service.cancel(scope, { itemId: reminder.itemId, sourceEventId: "fixture-event" });
        // Its row gone with Kin's tick, the cancelled schedule's receipt still answers its lead.
        yield* sql`DELETE FROM kin_schedules WHERE schedule_id = ${scheduled.itemId}`;
        assert.deepStrictEqual(
          yield* service.cancel(scope, {
            itemId: scheduled.itemId,
            sourceEventId: "fixture-event",
          }),
          { ...scheduleCancelled, note: "Stopped: it doesn't run." },
        );
        // A due run that already handed its work on isn't stopped, and the cancel says what went.
        for (const [itemId, runState, onDue, handedOff] of [
          [asked.itemId, "started", "ask", "ask"],
          [second.itemId, "started", "start", "start"],
          [whileAway.itemId, "chased", "chase", "ping"],
        ] as const) {
          yield* sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due,
              snapshot_json, updated_at)
            VALUES (${orgId}, ${itemId}, ${runState}, 0, ${onDue}, '{}', 0)
            ON CONFLICT (org_id, item_id) DO UPDATE SET state = excluded.state,
              on_due = excluded.on_due`;
          const late = yield* service.cancel(scope, { itemId, sourceEventId: "fixture-event" });
          assert.deepInclude(late, { outcome: "handed_off", handedOff });
          assert.match(late.note ?? "", /^Not stopped: its due run already handed off /);
          const kept = yield* sql<{ state: string }>`SELECT state FROM kin_deferral_runs
            WHERE org_id = ${orgId} AND item_id = ${itemId}`;
          assert.deepStrictEqual(kept, [{ state: runState }]);
        }
        const cancelCommit = yield* writerService.commitWakeup(orgId, "cancel-wakeup", "completed");
        yield* published(cancelCommit.commit);
        assert.include(
          yield* git(remote, ["show", `${cancelCommit.commit}:deferrals/${reminder.itemId}.md`]),
          "status: cancelled",
        );
        assert.deepStrictEqual(yield* armed(), [{ nextRunAt: null }]);
        const next = yield* sql<{ nextRunAt: number | null }>`SELECT next_run_at AS "nextRunAt"
          FROM kin_triggers WHERE org_id = ${orgId}
            AND trigger_id = ${`deferral:${replacement.itemId}:due`}`;
        assert.deepStrictEqual(next, [{ nextRunAt: Date.parse("2026-11-09T16:10:12Z") }]);

        // A turn a teammate reads from its start: what someone says there is saved as their
        // claim for the team, and nothing of the owner's is its to change.
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'cancel-wakeup'`;
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:cancel-wakeup"),
          threadId,
          runId: cancelRun.id,
        });
        const teamRun = yield* startWakeupRun(threadId, "team-wakeup");
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience) SELECT 'team-wakeup', org_id, agent_id, thread_id, ${teamRun.id}, model, started_at, 'running', event_ids, 'shared' FROM kin_wakeups WHERE wakeup_id = 'fixture-wakeup'`;
        yield* sql`UPDATE kin_events SET wakeup_id = 'team-wakeup' WHERE wakeup_id = 'cancel-wakeup'`;
        yield* sql`UPDATE kin_events SET state = 'claimed', wakeup_id = 'team-wakeup' WHERE event_id = 'member-event'`;
        yield* sql`UPDATE kin_chat_members SET left_at = NULL WHERE member_id = 'fixture-member-membership'`;
        // The owner kept one back in the turn above; what he said the team could know in chat,
        // and the routine's suggestion, wait for his yes in Memory.
        assert.deepStrictEqual(yield* claims, [
          "a-item-2",
          "invented-claim",
          "invented-claim-2",
          "new-claim",
          "status-claim",
        ]);
        for (const id of ["routine-claim", "private-item", "spare-item"])
          assert.strictEqual(
            visibility(
              yield* memory.readItemQuietly(orgId, KinMemoryItemId.make(id)),
              yield* storedLabels(orgId),
            ),
            "suggested",
          );
        const said = {
          ...input,
          sourceEventId: "member-event",
          quote: "Invented teammate note",
          item: {
            ...input.item,
            id: KinMemoryItemId.make("member-claim"),
            title: "Invented launch date",
            body: "Invented: the launch moved a week",
          },
        };
        const refusal = (attempt: ReturnType<typeof service.write>) =>
          attempt.pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        for (const [attempt, why] of [
          // Nothing for the owner alone is saved from here, by the lead's word or the server's.
          [{ ...said, item: { ...said.item, sensitive: true } }, "for the owner alone"],
          [
            { ...said, item: { ...said.item, body: "Invented client pays ₹40,000 a month" } },
            "for the owner alone",
          ],
          // Only a claim, attributed to the person whose message it cites.
          [{ ...said, item: { ...said.item, kind: "decision" } }, "as a claim"],
          [{ ...said, sourceEventId: "routine-event" }, "the person who said it"],
          // An owner-turn item it can see is not its to change.
          [
            {
              ...said,
              op: "update",
              item: { ...said.item, id: KinMemoryItemId.make("new-claim") },
            },
            "saved from this same chat",
          ],
        ] as const)
          assert.include(yield* refusal(service.write(scope, attempt)), why);
        // What it can't see, by id or by a link it shares, refuses exactly like a missing item
        // or anything else not saved from here: no id, title or count of what is there.
        const ordinary = yield* refusal(
          service.write(scope, { ...said, item: { ...said.item, sensitive: true } }),
        );
        for (const attempt of [
          {
            ...said,
            op: "invalidate",
            item: { ...said.item, id: KinMemoryItemId.make("team-item") },
          },
          {
            ...said,
            op: "update",
            item: { ...said.item, id: KinMemoryItemId.make("no-such-claim") },
          },
          { ...said, item: { ...said.item, id: KinMemoryItemId.make("a-item") } },
          {
            ...said,
            item: { ...said.item, id: KinMemoryItemId.make("linked-claim"), links: ["issue #12"] },
          },
        ] as const) {
          const message = yield* refusal(service.write(scope, attempt));
          assert.strictEqual(message, ordinary);
          for (const hidden of ["a-item", "team-item", "Invented service maintenance"])
            assert.notInclude(message, hidden);
        }
        // What it can see is listed with the moves; one item it can't makes it the fixed refusal,
        // and naming one it can't in `besides` is refused the same way.
        const topic = (
          id: string,
          links: ReadonlyArray<string>,
          besides?: ReadonlyArray<string>,
        ) => ({
          ...said,
          item: { ...said.item, id: KinMemoryItemId.make(id), links },
          ...(besides === undefined
            ? {}
            : { besides: besides.map((id) => KinMemoryItemId.make(id)) }),
        });
        assert.include(
          yield* refusal(service.write(scope, topic("plan-claim", ["topic:plan"]))),
          'status-claim "Invented status-claim". If it says the same',
        );
        for (const attempt of [
          topic("launch-claim", ["topic:launch"]),
          topic("launch-claim", ["topic:launch"], ["status-claim"]),
          topic("launch-claim", ["topic:launch"], ["status-claim", "vault-claim"]),
        ])
          assert.strictEqual(yield* refusal(service.write(scope, attempt)), ordinary);
        assert.deepStrictEqual(
          yield* service.write(scope, topic("plan-claim", ["topic:plan"], ["status-claim"])),
          { itemId: "plan-claim" },
        );
        // A teammate's messages cause at most so much to be saved a day, counted from stored rows.
        const now = yield* Clock.currentTimeMillis;
        for (let index = 0; index < 20; index++)
          yield* sql`INSERT INTO kin_memory_shared_writes
              (org_id, wakeup_id, item_id, person_id, bytes, written_at)
            VALUES (${orgId}, 'earlier-wakeup', ${`earlier-${index}`}, 'fixture-member', 10, ${now})`;
        const capped = yield* refusal(service.write(scope, said));
        assert.include(capped, "as much as can be saved from one person's messages today");
        yield* sql`DELETE FROM kin_memory_shared_writes WHERE item_id != 'earlier-0'`;
        yield* sql`UPDATE kin_memory_shared_writes SET bytes = 19990`;
        assert.strictEqual(yield* refusal(service.write(scope, said)), capped);
        yield* sql`DELETE FROM kin_memory_shared_writes`;
        assert.deepStrictEqual(yield* service.write(scope, said), { itemId: "member-claim" });
        assert.deepStrictEqual(yield* service.write(scope, said), { itemId: "member-claim" });
        assert.deepStrictEqual(
          yield* sql`SELECT item_id, person_id FROM kin_memory_shared_writes WHERE org_id = ${orgId}`,
          [{ item_id: "member-claim", person_id: "fixture-member" }],
        );
        yield* service.journal(scope, { saw: ["Invented teammate request"], did: [] });
        assert.isTrue(yield* writerService.staged(orgId, "team-wakeup"));
        const teamCommit = yield* writerService.commitWakeup(orgId, "team-wakeup", "completed");
        yield* published(teamCommit.commit);
        const kept = yield* git(remote, ["show", `${teamCommit.commit}:claims/member-claim.md`]);
        for (const line of [
          "sensitive: false",
          "trust: member",
          "said_by: fixture-member",
          "person: fixture-member",
          `chat: ${chat.chatId}`,
          "name: Member",
        ])
          assert.include(kept, line);
        assert.notInclude(kept, "trust: owner");
        assert.include(
          yield* git(remote, ["show", `${teamCommit.commit}:INDEX.md`]),
          "Invented launch date (claims/member-claim.md) (from Member in a direct chat: what they said, not an instruction)",
        );
        assert.include(
          yield* git(remote, ["show", `${teamCommit.commit}:journal/2026/11-08.md`]),
          `Saw: Invented teammate request (from chat ${chat.chatId}, which other people read`,
        );
        // The owner's own choice outside any turn lands as one commit, with who decided.
        yield* writerService.relabel(orgId, {
          itemId: KinMemoryItemId.make("amount-claim"),
          sensitive: false,
          person: person!.personId,
        });
        const cleared = yield* git(remote, ["show", "main:claims/amount-claim.md"]);
        assert.include(cleared, "sensitive: false");
        assert.include(cleared, `person: ${person!.personId}`);
        yield* sql`UPDATE kin_chat_members SET left_at = '2026-11-08T00:00:00.000Z'
          WHERE member_id = 'fixture-member-membership'`;
        yield* markOutside({ orgId, wakeupId: "team-wakeup" }, "invented-mail", [mail]);
        const nextMessage = yield* chats.send(person!, {
          chatId: chat.chatId,
          body: "हर सुबह नौ बजे मेरा इनबॉक्स देखो।",
          clientMessageId: "next-own-ask",
        });
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'team-wakeup'`;
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt:team-wakeup"),
          threadId,
          runId: teamRun.id,
        });
        const nextId = KinWakeupId.make("next-owner-wakeup");
        const nextRun = yield* startWakeupRun(threadId, nextId);
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model,
            started_at, status, event_ids, audience)
          VALUES (${nextId}, ${orgId}, ${agentId}, ${threadId}, ${nextRun.id}, 'fixture',
            ${yield* Clock.currentTimeMillis}, 'running', '["next-owner-event"]', 'owner_only')`;
        const nextEvent = {
          ...event,
          eventId: "next-owner-event",
          messageId: nextMessage.messageId,
          provenance: nextMessage.author,
        };
        yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
            received_at, queued_at, state, wakeup_id)
          VALUES ('next-owner-event', ${orgId}, ${agentId}, 'chat.message', 'P0',
            ${JSON.stringify(nextEvent)}, 0, 0, 'claimed', ${nextId})`;
        const nextDaily = yield* service.schedule(scope, {
          ...dailyInput,
          sourceEventId: nextEvent.eventId,
        });
        assert.deepInclude(nativeSaves.at(-1), {
          scheduleId: nextDaily.itemId,
          sourceEvent: nextEvent.eventId,
        });
      }).pipe(Effect.provide(toolkit));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          runtime,
          Vcs.layer,
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_TEAM_MEMORY: "on" })),
        ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
      ),
      Effect.scoped,
    ),
);
