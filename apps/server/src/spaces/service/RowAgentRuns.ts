import { ProjectId, RunId, ThreadId, type EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { processZone } from "../databases/computed/Zone.ts";
import * as DatabaseStore from "../databases/DatabaseStore.ts";
import { strictOption } from "../databases/Json.ts";
import * as Liveness from "../databases/Liveness.ts";
import * as RowStore from "../databases/RowStore.ts";
import * as SchemaStore from "../databases/SchemaStore.ts";
import { dbError, isoNow, trashed } from "../databases/Types.ts";
import { rowPropertyLines } from "../databases/rowText.ts";
import * as PageSessions from "../PageSessions.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { purgeAgentRequests, type AskSession } from "./AgentAsks.ts";
import { checkIds, getPageRow, isServiceError, strict, validateRaw } from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeRuns = Schema.decodeUnknownEffect(C.SpaceRowAgentRunsInput, strict);
const buttonConfig = strictOption(C.SpaceKnownPropertyConfig.agent_button);
const SCAN_LIMIT = 2 * C.SPACE_ROW_AGENT_RUNS_MAX;

export interface RowAgentRunRefs {
  readonly environmentId: EnvironmentId;
  readonly requestId: string;
  readonly dataSourceId: C.SpaceDataSourceId;
  readonly pageId: C.SpacePageId;
  readonly propertyId: C.SpacePropertyId;
}
export interface PrepareRowAgentRunInput extends RowAgentRunRefs {
  /** The session id a new run would create; bounded here before anything launches. */
  readonly threadId?: string;
}
export interface PreparedRowAgentRun {
  readonly row: { readonly id: C.SpacePageId; readonly title: string };
  readonly databaseId: string;
  readonly databaseTitle: string;
  readonly label: string | undefined;
  readonly prompt: string;
  readonly lines: readonly string[];
  readonly existing: AskSession | undefined;
}
export interface RecordRowAgentRunInput extends RowAgentRunRefs, AskSession {}

interface RequestRow {
  readonly page_id: string;
  readonly project_id: string;
  readonly thread_id: string;
  readonly run_id: string;
  readonly data_source_id: string | null;
  readonly property_id: string | null;
}
interface RunRow extends RequestRow {
  readonly created_at_ms: number;
}

const toSession = (row: RequestRow): AskSession => ({
  projectId: ProjectId.make(row.project_id),
  threadId: ThreadId.make(row.thread_id),
  runId: RunId.make(row.run_id),
});

const findRequest = Effect.fn("SpacesRowAgentRuns.find")(function* (requestId: string) {
  const sql = yield* SpacesSql.SpacesSql;
  const [row] =
    yield* sql<RequestRow>`SELECT page_id, project_id, thread_id, run_id, data_source_id, property_id
    FROM spaces_agent_requests WHERE request_id = ${requestId}`;
  return row;
});

const sameRun = (row: RequestRow, refs: RowAgentRunRefs) =>
  row.page_id === refs.pageId &&
  row.data_source_id === refs.dataSourceId &&
  row.property_id === refs.propertyId;

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read, run } = rt;

  const prepareRowAgentRun = Effect.fn("SpacesService.prepareRowAgentRun")(function* (
    input: PrepareRowAgentRunInput,
  ) {
    const environmentId = yield* admit();
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* read(environmentId, (meta) =>
      Effect.gen(function* () {
        yield* checkIds(input);
        const page = yield* getPageRow(input.pageId);
        if (page.data_source_id !== input.dataSourceId || page.row_template === 1)
          return yield* dbError("not_a_row");
        if (page.trash_batch_id !== null) return yield* trashed();
        yield* Liveness.assertPageLive(page.page_id);
        const source = yield* DatabaseStore.getLiveDataSource(input.dataSourceId);
        const snapshot = yield* SchemaStore.load(input.dataSourceId);
        const property = snapshot.byId.get(input.propertyId);
        const config =
          property !== undefined &&
          property.deletedAtMs === null &&
          property.type === "agent_button"
            ? buttonConfig(property.config)
            : undefined;
        if (config === undefined || config.prompt.trim() === "")
          return yield* dbError("invalid_property_config", input.propertyId);
        const stored = yield* findRequest(input.requestId);
        if (stored !== undefined && !sameRun(stored, input))
          return yield* new C.SpaceValidationError({ reason: "invalid_input" });
        const database = yield* DatabaseStore.getDatabase(source.database_id);
        const { rows, related } = yield* RowStore.hydrate(snapshot, [page], undefined, {
          nowMs: meta.observed_time_ms,
          timeZone: processZone,
        });
        return {
          row: { id: page.page_id, title: page.title },
          databaseId: source.database_id,
          databaseTitle: database.title,
          label: config.label,
          prompt: config.prompt,
          lines: rowPropertyLines({
            properties: snapshot.live,
            cells: rows[0]?.cells ?? {},
            related,
          }),
          existing: stored === undefined ? undefined : toSession(stored),
        };
      }),
    );
  });

  const recordRowAgentRun = Effect.fn("SpacesService.recordRowAgentRun")(function* (
    input: RecordRowAgentRunInput,
  ) {
    const environmentId = yield* admit();
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* run(environmentId, (meta) =>
      Effect.gen(function* () {
        yield* checkIds({
          environmentId: input.environmentId,
          requestId: input.requestId,
          dataSourceId: input.dataSourceId,
          pageId: input.pageId,
          propertyId: input.propertyId,
        });
        const sql = yield* SpacesSql.SpacesSql;
        const page = yield* getPageRow(input.pageId);
        yield* purgeAgentRequests(meta.observed_time_ms);
        yield* sql`INSERT INTO spaces_agent_requests (request_id, page_id, project_id, thread_id, run_id, created_at_ms, data_source_id, property_id)
          VALUES (${input.requestId}, ${page.page_id}, ${input.projectId}, ${input.threadId}, ${input.runId}, ${meta.observed_time_ms}, ${input.dataSourceId}, ${input.propertyId})
          ON CONFLICT (request_id) DO NOTHING`;
        const stored = yield* findRequest(input.requestId);
        if (stored === undefined || !sameRun(stored, input))
          return yield* new C.SpaceValidationError({ reason: "invalid_input" });
        const session = toSession(stored);
        yield* PageSessions.note(page.page_id, session.threadId, "asked", meta.observed_time_ms);
        return session;
      }),
    );
  });

  // Rows of trashed pages and removed buttons stay listed; clients render only live button cells.
  const listRowAgentRuns = Effect.fn("SpacesService.listRowAgentRuns")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeRuns),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* read(environmentId, () =>
      Effect.gen(function* () {
        yield* checkIds(input);
        yield* DatabaseStore.getLiveDataSource(input.dataSourceId);
        const sql = yield* SpacesSql.SpacesSql;
        const rows =
          yield* sql<RunRow>`SELECT page_id, project_id, thread_id, run_id, created_at_ms, data_source_id, property_id
          FROM spaces_agent_requests WHERE data_source_id = ${input.dataSourceId}
          ORDER BY created_at_ms DESC, request_id LIMIT ${SCAN_LIMIT}`;
        const seen = new Set<string>();
        const items: C.SpaceRowAgentRun[] = [];
        for (const row of rows) {
          const key = `${row.page_id}\u0000${row.property_id}`;
          if (row.property_id === null || seen.has(key)) continue;
          seen.add(key);
          items.push({
            pageId: C.SpacePageId.make(row.page_id),
            propertyId: C.SpacePropertyId.make(row.property_id),
            ...toSession(row),
            createdAt: isoNow(row.created_at_ms),
          });
          if (items.length === C.SPACE_ROW_AGENT_RUNS_MAX) break;
        }
        const result: C.SpaceRowAgentRunsResult = { dataSourceId: input.dataSourceId, items };
        return result;
      }),
    );
  });

  return { prepareRowAgentRun, recordRowAgentRun, listRowAgentRuns };
};
