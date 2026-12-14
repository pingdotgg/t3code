import { makeForkBotQuestions } from "./ForkBotQuestions.ts";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { upgradeFleetMessageSearch } from "./ForkFleetSearch.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly settledAt?: DateTime.Utc;
    readonly title?: string;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: overrides.title ?? "Untitled",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: overrides.settledAt === undefined ? null : "settled",
    settledAt: overrides.settledAt ?? null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant",
  text: string,
  options: { readonly minute?: number; readonly createdBy?: "user" | "agent" } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: options.createdBy ?? (role === "user" ? "user" : "agent"),
    creationSource: role === "user" ? "web" : "provider",
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

const insertPickerAnswer = (
  threadId: ThreadId,
  id: string,
  answers: Record<string, string | ReadonlyArray<string>>,
  minute: number,
) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at,
          resolved_at, payload_json)
      VALUES (${id}, ${threadId}, ${`node:${id}`}, NULL, 'user_input', 'resolved',
        ${DateTime.formatIso(at(minute - 1))}, ${DateTime.formatIso(at(minute))},
        ${JSON.stringify({ id, kind: "user_input", status: "resolved", answers })})
    `,
  );

const apply = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    Effect.forEach(events, projections.apply, { discard: true }),
  );

it.layer(layerTest)("fork fleet search", (it) => {
  it.effect(
    "indexes only the destination of a live credential call and keeps an email draft independent",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const inbox = yield* makeForkBotQuestions;
        const project = ProjectId.make("project:credentials");
        const tid = ThreadId.make("thread:credentials");
        yield* createProject(project);
        yield* apply([thread(tid, project)]);
        const now = DateTime.formatIso(at(1));
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES ('run:cred',${tid},1,'codex','codex','running',${now},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
        VALUES ('secret:1',${tid},'run:cred',1,'secret_request','waiting',${now},'{"secretStatus":"pending","reason":"private-example"}'),
        ('comma-draft:1',${tid},'run:cred',2,'comma_draft','completed',${now},${JSON.stringify({ platform: "gmail", startedAt: now, draftStatus: "open", text: "Hello", url: "https://example.invalid", conversationId: "conv" })})`;
        const result = yield* inbox;
        assert.deepStrictEqual(result.secretThreads, [tid]);
        assert.isFalse(JSON.stringify(result).includes("private-example"));
        assert.deepStrictEqual(
          result.drafts.map((d) => d.platform),
          ["gmail"],
        );
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run:cred'`;
        assert.deepStrictEqual((yield* inbox).secretThreads, []);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='rolled_back' WHERE run_id='run:cred'`;
        assert.lengthOf((yield* inbox).drafts, 0);
      }),
  );
  it.effect("keeps a regular thread decision searchable after it leaves the Inbox", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* makeForkBotQuestions;
      const project = ProjectId.make("project:music");
      const tid = ThreadId.make("thread:music");
      yield* createProject(project);
      yield* apply([thread(tid, project)]);
      const requestId = "fork:inbox:mix:0";
      const questions = [
        {
          id: "decision-1",
          question: "Which version?",
          header: "Crossfade",
          options: [],
          forkRevision: 1,
          forkContext: "Compare the harpsichord intros.",
        },
      ];
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id,thread_id,node_id,provider_turn_id,kind,status,created_at,resolved_at,payload_json)
        VALUES (${requestId},${tid},'node:mix',NULL,'user_input','pending',${DateTime.formatIso(at(1))},NULL,
          ${JSON.stringify({ responseCapability: { type: "message" } })})`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,node_id,ordinal,type,status,updated_at,payload_json)
        VALUES (${"item:" + requestId},${tid},'node:mix',1,'user_input_request','waiting',${DateTime.formatIso(at(1))},
          ${JSON.stringify({ requestId, questions })})`;
      assert.deepStrictEqual(
        (yield* inbox).questions.map((q) => q.questions[0]?.forkContext),
        [questions[0]!.forkContext],
      );
      yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='resolved' WHERE runtime_request_id=${requestId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status='completed', payload_json=${JSON.stringify({ requestId, questions, questionAnswer: { answers: { "decision-1": "Overture" } } })} WHERE turn_item_id=${"item:" + requestId}`;
      assert.lengthOf((yield* inbox).questions, 0);
      yield* sql`WITH RECURSIVE newer(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM newer WHERE n<1001)
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,node_id,ordinal,type,status,updated_at,payload_json)
      SELECT 'item:fork:inbox:newer:'||n,${tid},'node:new:'||n,1+n,'user_input_request','completed',${DateTime.formatIso(at(2))},
        ${JSON.stringify({ questions: [{ ...questions[0], header: "Mix", forkContext: "Compare the piano intros." }], internal: "neverindexmetadata" })} FROM newer`;
      assert.lengthOf((yield* search.search({ query: "neverindexmetadata" })).matches, 0);
      for (const query of ["harpsichord", "Overture", "Crossfade"]) {
        assert.deepStrictEqual(
          (yield* search.search({ query })).matches.map((m) => m.threadId),
          [tid],
        );
        assert.deepStrictEqual(
          (yield* search.searchThreads({ query, projectId: project })).matches.map(
            (m) => m.threadId,
          ),
          [tid],
        );
      }
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id=${"item:" + requestId}`;
      assert.lengthOf(yield* sql`SELECT 1 FROM fork_inbox_search WHERE text MATCH 'Overture'`, 0);
    }),
  );
  it.effect("finds messages agents sent in, as bot-sent, and keeps them out of client search", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:handoff");
      const bot = ThreadId.make("thread:handoff-bot");
      yield* createProject(project);
      yield* apply([
        thread(bot, project),
        message(bot, "handoff", "user", "the lighthouse budget is approved", {
          createdBy: "agent",
          minute: 2,
        }),
      ]);
      const { matches } = yield* search.searchThreads({ query: "lighthouse", projectId: project });
      assert.deepStrictEqual(
        matches.map((match) => [
          match.threadId,
          match.source,
          match.author,
          match.messageCreatedAt,
        ]),
        [[bot, "user", "bot-sent", DateTime.formatIso(at(2))]],
      );
      assert.deepStrictEqual((yield* search.search({ query: "lighthouse" })).matches, []);
    }),
  );

  it.effect("still reads the messages of a thread whose title matches, ranked with the rest", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:titled");
      const bot = ThreadId.make("thread:scheduler-bot");
      const other = ThreadId.make("thread:scheduler-other");
      yield* createProject(project);
      yield* apply([
        thread(bot, project, { title: "Scheduler" }),
        message(bot, "scheduler-rule", "user", "the scheduler never books before 9am", {
          minute: 2,
        }),
        thread(other, project),
        message(other, "scheduler-ask", "assistant", "asked the scheduler for a slot", {
          minute: 3,
        }),
      ]);
      const { matches } = yield* search.searchThreads({ query: "scheduler", projectId: project });
      assert.deepStrictEqual(
        matches.map((match) => [match.threadId, match.source, match.author]),
        [
          [bot, "title", undefined],
          [bot, "user", "user"],
          [other, "assistant", "agent"],
        ],
      );
    }),
  );

  it.effect("finds archived and settled threads and answers in a question card", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:archive");
      const archived = ThreadId.make("thread:archived-bot");
      const settled = ThreadId.make("thread:settled-bot");
      const asked = ThreadId.make("thread:asked-bot");
      yield* createProject(project);
      yield* apply([
        thread(archived, project, { archivedAt: at(3) }),
        message(archived, "archived-turn", "user", "move the quokka shoot to Friday"),
        thread(settled, project, { settledAt: at(3) }),
        message(settled, "settled-turn", "user", "the quokka permit is filed"),
        thread(asked, project),
        message(asked, "async-answer:request-1", "user", "Which quokka venue?\nThe north pier"),
      ]);
      const { matches } = yield* search.searchThreads({ query: "quokka", projectId: project });
      assert.sameMembers(
        matches.map((match) => match.threadId),
        [archived, settled, asked],
      );
      assert.deepStrictEqual(
        (yield* search.search({ query: "quokka" })).matches.map((match) => match.threadId),
        [settled],
      );
    }),
  );

  it.effect("finds the user's picker answers with when they were given", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:picker");
      const bot = ThreadId.make("thread:picker-bot");
      yield* createProject(project);
      yield* apply([thread(bot, project)]);
      yield* insertPickerAnswer(
        bot,
        "request:picker-1",
        {
          "Which database engine?": "Postgres (Recommended)",
          "Which wombat feeds go on the USB?": ["Morning", "Evening"],
        },
        9,
      );
      yield* insertPickerAnswer(bot, "request:picker-2", { "Unrelated?": "yes" }, 10);
      const { matches } = yield* search.searchThreads({
        query: "wombat feeds",
        projectId: project,
      });
      assert.deepStrictEqual(
        matches.map((match) => [match.source, match.author, match.messageCreatedAt]),
        [["picker", "user", DateTime.formatIso(at(9))]],
      );
      assert.include(matches[0]?.snippet, "Which wombat feeds go on the USB? Morning, Evening");
      assert.deepStrictEqual((yield* search.search({ query: "wombat" })).matches, []);
    }),
  );

  it.effect("ranks the user's turns and picker answers above newer agent and bot-sent text", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:ranking");
      const said = ThreadId.make("thread:user-said");
      const picked = ThreadId.make("thread:user-picked");
      const replied = ThreadId.make("thread:agent-replied");
      const sent = ThreadId.make("thread:bot-sent");
      yield* createProject(project);
      yield* apply([
        thread(said, project),
        message(said, "said", "user", "ship the pelican build", { minute: 1 }),
        thread(picked, project),
        thread(replied, project),
        message(replied, "replied", "assistant", "the pelican build shipped", { minute: 20 }),
        thread(sent, project),
        message(sent, "sent", "user", "pelican build is green", { createdBy: "agent", minute: 21 }),
      ]);
      yield* insertPickerAnswer(picked, "request:pelican", { "Ship pelican?": "Yes" }, 2);
      const { matches } = yield* search.searchThreads({ query: "pelican", projectId: project });
      // Upstream's ranking orders the rest: an untouched thread a bot wrote in sinks.
      assert.deepStrictEqual(
        matches.slice(0, 2).map((match) => match.author),
        ["user", "user"],
      );
      assert.sameMembers(
        matches.slice(2).map((match) => match.author),
        ["bot-sent", "agent"],
      );
      assert.sameMembers(
        matches.slice(0, 2).map((match) => match.threadId),
        [said, picked],
      );
    }),
  );

  it.effect("indexes earlier sent-in messages once when the database upgrades", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:upgrade");
      const bot = ThreadId.make("thread:upgrade-bot");
      yield* createProject(project);
      // The trigger before fleet search, which indexed only what the user wrote.
      yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
      yield* sql`
        CREATE TRIGGER orchestration_v2_message_search_insert
        AFTER INSERT ON orchestration_v2_projection_messages
        WHEN COALESCE(json_extract(new.payload_json, '$.createdBy'), 'user') = 'user'
        BEGIN
          INSERT INTO orchestration_v2_message_search (rowid, text)
          VALUES (new.rowid, json_extract(new.payload_json, '$.text'));
        END
      `;
      yield* apply([
        thread(bot, project),
        message(bot, "upgrade-user", "user", "the narwhal launch moved", { minute: 1 }),
        message(bot, "upgrade-sent", "user", "narwhal handoff notes", {
          createdBy: "agent",
          minute: 2,
        }),
      ]);
      const indexed = sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM orchestration_v2_message_search
        WHERE orchestration_v2_message_search MATCH '"narwhal"'
      `;
      assert.strictEqual((yield* indexed)[0]?.count, 1);
      yield* upgradeFleetMessageSearch(sql);
      yield* upgradeFleetMessageSearch(sql);
      assert.strictEqual((yield* indexed)[0]?.count, 2);
      const { matches } = yield* search.searchThreads({
        query: "handoff notes",
        projectId: project,
      });
      assert.deepStrictEqual(
        matches.map((match) => match.author),
        ["bot-sent"],
      );
      // The new trigger indexes the next sent-in message as it lands.
      yield* apply([
        message(bot, "upgrade-later", "user", "narwhal follow-up", {
          createdBy: "agent",
          minute: 3,
        }),
      ]);
      assert.strictEqual((yield* indexed)[0]?.count, 3);
    }),
  );
});
