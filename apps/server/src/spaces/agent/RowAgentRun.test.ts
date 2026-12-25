import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { databaseKit, exec, pid, validationReason } from "../service/Databases.testkit.ts";
import { boot, env, fixture, recoveryIntent } from "../service/Spaces.testkit.ts";
import { existingId, harness, projectId } from "./SpaceAgent.testkit.ts";
import { rowAgentRunMessage } from "./rowRunMessage.ts";

const button = pid("run0001");
const note = pid("note001");
const run = (text: string) => [{ text, marks: [] }];

const seed = Effect.fn("RowAgentRunTest.seed")(function* () {
  const { service, common, page } = yield* boot();
  const kit = databaseKit(service, common, page.spaceId);
  const created = yield* kit.create("Bugs", {
    appendToPageId: page.id,
    properties: [{ id: note, name: "Note", type: "text" }],
  });
  const ds = created.dataSourceId;
  yield* kit.schema(ds, [
    {
      op: "addProperty",
      property: {
        id: button,
        name: "Triage",
        type: "agent_button",
        config: { prompt: "Triage this bug", label: "Triage" },
      },
    },
  ]);
  const rows = (yield* kit.addRows(ds, [
    { title: "One", cells: { [note]: run("hello") } },
    { title: "Two" },
    { title: "Template", asTemplate: true },
  ])).rows.map((row) => row.pageId);
  const input = (
    requestId: string,
    overrides: Partial<C.SpaceRowAgentRunInput> = {},
  ): C.SpaceRowAgentRunInput => ({
    ...env,
    requestId,
    dataSourceId: ds,
    pageId: rows[0]!,
    propertyId: button,
    target: { kind: "thread", threadId: existingId },
    creationSource: "web",
    ...overrides,
  });
  const failure = <A>(effect: Effect.Effect<A, C.SpaceServiceError>) =>
    effect.pipe(
      Effect.flip,
      Effect.map((error) => (error._tag === "SpaceDatabaseError" ? error.reason : error._tag)),
    );
  return { service, common, page, kit, created, ds, rows, input, failure };
});

it.layer(NodeServices.layer)("SpaceAgentService.runRow", (it) => {
  it.effect("starts a session titled after the row with the row's context and message", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, launches } = yield* harness();
        const { input, ds, rows, created, service: spaces } = yield* seed();
        const result = yield* service.runRow(
          input("click-1", { target: { kind: "new", projectId }, creationSource: "mobile" }),
        );
        assert.deepEqual(result, {
          status: "sent",
          projectId,
          threadId: "space-row-run-thread:click-1",
          runId: "run-new",
        });
        const [call] = yield* Ref.get(launches);
        assert.equal(call?.commandId, "space-row-run:click-1");
        assert.equal(call?.messageId, "space-row-run-message:click-1");
        assert.equal(call?.threadId, "space-row-run-thread:click-1");
        assert.equal(call?.title, "Triage: One");
        assert.equal(call?.createdBy, "user");
        assert.equal(call?.creationSource, "mobile");
        assert.equal(call?.context?.records.length, 1);
        assert.equal(
          call?.text,
          rowAgentRunMessage({
            label: "Triage",
            rowTitle: "One",
            databaseTitle: "Bugs",
            prompt: "Triage this bug",
            lines: ["- Note: hello"],
            environmentId: env.environmentId,
            databaseId: created.databaseId,
            dataSourceId: ds,
            pageId: rows[0]!,
          }),
        );
        const stored = yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql`SELECT page_id, data_source_id, property_id, thread_id FROM spaces_agent_requests`;
          }),
        );
        assert.deepEqual(stored, [
          {
            page_id: rows[0],
            data_source_id: ds,
            property_id: button,
            thread_id: "space-row-run-thread:click-1",
          },
        ]);
        const sessions = yield* spaces.listPageSessions({ ...env, pageId: rows[0]! });
        assert.deepEqual(
          sessions.items.map((item) => ({ threadId: item.threadId, reasons: item.reasons })),
          [{ threadId: ThreadId.make("space-row-run-thread:click-1"), reasons: ["asked"] }],
        );
      }),
    ),
  );

  it.effect("sends to an existing session and replays the same click without a second send", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends, launches } = yield* harness();
        const { input } = yield* seed();
        const first = yield* service.runRow(input("click-2"));
        assert.deepEqual(first, {
          status: "sent",
          projectId,
          threadId: existingId,
          runId: "run-sent",
        });
        assert.equal((yield* Ref.get(sends))[0]?.commandId, "space-row-run:click-2");
        const second = yield* service.runRow(input("click-2"));
        assert.deepEqual(second, first);
        assert.equal((yield* Ref.get(sends)).length, 1);
        assert.equal((yield* Ref.get(launches)).length, 0);
      }),
    ),
  );

  it.effect("refuses a reused click id and an over-long one before launching anything", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends, launches } = yield* harness();
        const { input, rows, failure } = yield* seed();
        yield* service.runRow(input("click-3"));
        assert.equal(
          yield* failure(service.runRow(input("click-3", { pageId: rows[1]! }))),
          "SpaceValidationError",
        );
        assert.equal(
          yield* failure(
            service.runRow(input("r".repeat(120), { target: { kind: "new", projectId } })),
          ),
          "SpaceLimitExceededError",
        );
        assert.equal((yield* Ref.get(sends)).length, 1);
        assert.equal((yield* Ref.get(launches)).length, 0);
      }),
    ),
  );

  it.effect("records a new session whose allocated run id is longer than the click id", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, launches } = yield* harness({ allocatedRunIds: true });
        const { input } = yield* seed();
        const target = { kind: "new", projectId } as const;
        const first = yield* service.runRow(input("c".repeat(90), { target }));
        assert.equal(first.runId.length > 128, true);
        assert.deepEqual(yield* service.runRow(input("c".repeat(90), { target })), first);
        assert.equal((yield* Ref.get(launches)).length, 1);
      }),
    ),
  );

  it.effect("refuses templates, foreign pages and trashed rows", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends } = yield* harness();
        const { input, rows, failure, kit, page, common, service: spaces } = yield* seed();
        const other = yield* kit.create("Other", { appendToPageId: page.id });
        const foreign = (yield* kit.addRows(other.dataSourceId, [{ title: "x" }])).rows[0]!.pageId;
        assert.equal(
          yield* failure(service.runRow(input("c-4", { pageId: rows[2]! }))),
          "not_a_row",
        );
        assert.equal(
          yield* failure(service.runRow(input("c-5", { pageId: foreign }))),
          "not_a_row",
        );
        yield* spaces.trashPage(
          yield* recoveryIntent(spaces, common, rows[1]!, "trash", "trash-two"),
        );
        assert.equal(
          yield* validationReason(service.runRow(input("c-6", { pageId: rows[1]! }))),
          "trashed",
        );
        assert.equal((yield* Ref.get(sends)).length, 0);
      }),
    ),
  );

  it.effect("needs a live button with a prompt on that data source", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends } = yield* harness();
        const { input, failure, kit, ds } = yield* seed();
        yield* kit.schema(ds, [
          {
            op: "addProperty",
            property: { id: pid("blank001"), name: "Blank", type: "agent_button" },
          },
          { op: "addProperty", property: { id: pid("plain001"), name: "Plain", type: "text" } },
        ]);
        for (const propertyId of [pid("blank001"), pid("plain001"), pid("missing1")])
          assert.equal(
            yield* failure(service.runRow(input(`bad-${propertyId}`, { propertyId }))),
            "invalid_property_config",
          );
        yield* kit.schema(ds, [{ op: "removeProperty", propertyId: button }]);
        assert.equal(yield* failure(service.runRow(input("removed"))), "invalid_property_config");
        assert.equal((yield* Ref.get(sends)).length, 0);
      }),
    ),
  );

  it.effect("lists the latest run per row and button, ignoring asks and other data sources", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service } = yield* harness();
        const { input, ds, rows, kit, page, common, service: spaces } = yield* seed();
        const listed = () => spaces.listRowAgentRuns({ ...env, dataSourceId: ds });
        yield* service.runRow(input("old"));
        yield* service.runRow(input("new"));
        yield* service.runRow(input("two", { pageId: rows[1]! }));
        const other = yield* kit.create("Other", { appendToPageId: page.id });
        yield* spaces.createRows({
          ...common,
          mutationId: "other-row",
          dataSourceId: other.dataSourceId,
          rows: [{ title: "y" }],
        });
        yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE spaces_agent_requests SET created_at_ms = 100 WHERE request_id = 'old'`;
            yield* sql`UPDATE spaces_agent_requests SET created_at_ms = 200 WHERE request_id = 'new'`;
            yield* sql`UPDATE spaces_agent_requests SET created_at_ms = 150 WHERE request_id = 'two'`;
            yield* sql`INSERT INTO spaces_agent_requests (request_id, page_id, project_id, thread_id, run_id, created_at_ms)
              VALUES ('ask-row', ${rows[0]!}, 'p', 't', 'r', 900)`;
          }),
        );
        const result = yield* listed();
        assert.deepEqual(
          result.items.map((item) => [item.pageId, item.propertyId, item.createdAt]),
          [
            [rows[0], button, "1970-01-01T00:00:00.200Z"],
            [rows[1], button, "1970-01-01T00:00:00.150Z"],
          ],
        );
        assert.equal(result.dataSourceId, ds);
        assert.deepEqual(
          (yield* spaces.listRowAgentRuns({ ...env, dataSourceId: other.dataSourceId })).items,
          [],
        );
      }),
    ),
  );

  it.effect("caps the list at 200 and refuses a dead database", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { input, ds, rows, created, page, common, service: spaces } = yield* seed();
        yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (let i = 0; i < 250; i++)
              yield* sql`INSERT INTO spaces_agent_requests (request_id, page_id, project_id, thread_id, run_id, created_at_ms, data_source_id, property_id)
                VALUES (${`bulk-${i}`}, ${rows[0]!}, 'p', 't', 'r', ${i}, ${ds}, ${`prop-${i}`})`;
          }),
        );
        const result = yield* spaces.listRowAgentRuns({ ...env, dataSourceId: ds });
        assert.equal(result.items.length, 200);
        assert.equal(result.items[0]?.propertyId, "prop-249");
        const host = yield* spaces.getPage({ ...env, pageId: page.id });
        yield* spaces.applyBlockBatch({
          ...common,
          mutationId: "drop-home",
          pageId: page.id,
          baseRevision: host.page.revision,
          generation: 0,
          mutations: [{ kind: "delete", blockId: created.block!.blockId }],
        });
        assert.equal(
          yield* validationReason(spaces.listRowAgentRuns({ ...env, dataSourceId: ds })),
          "trashed",
        );
        const { service } = yield* harness();
        assert.equal(yield* validationReason(service.runRow(input("dead"))), "trashed");
      }),
    ),
  );
});
