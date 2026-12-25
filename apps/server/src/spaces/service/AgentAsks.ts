import { ProjectId, RunId, ThreadId, type EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Liveness from "../databases/Liveness.ts";
import * as PageSessions from "../PageSessions.ts";
import * as ReferenceStore from "../ReferenceStore.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { checkIds, getPageRow } from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PURGE_BATCH = 100;

export interface AskSession {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

export interface PrepareAgentAskInput {
  readonly environmentId: EnvironmentId;
  readonly requestId: string;
  readonly pageId: C.SpacePageId;
  readonly blockId?: C.SpaceBlockId;
  readonly threadId?: string;
}

export interface RecordAgentAskInput extends AskSession {
  readonly environmentId: EnvironmentId;
  readonly requestId: string;
  readonly pageId: C.SpacePageId;
}

interface RequestRow {
  readonly page_id: string;
  readonly project_id: string;
  readonly thread_id: string;
  readonly run_id: string;
}

const toSession = (row: RequestRow): AskSession => ({
  projectId: ProjectId.make(row.project_id),
  threadId: ThreadId.make(row.thread_id),
  runId: RunId.make(row.run_id),
});

const findRequest = Effect.fn("SpacesAgentAsks.find")(function* (requestId: string) {
  const sql = yield* SpacesSql.SpacesSql;
  const [row] = yield* sql<RequestRow>`SELECT page_id, project_id, thread_id, run_id
    FROM spaces_agent_requests WHERE request_id = ${requestId}`;
  return row;
});

export const purgeAgentRequests = Effect.fn("SpacesAgentAsks.purge")(function* (nowMs: number) {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`DELETE FROM spaces_agent_requests WHERE request_id IN (
    SELECT request_id FROM spaces_agent_requests WHERE created_at_ms < ${nowMs - REQUEST_RETENTION_MS}
    ORDER BY created_at_ms LIMIT ${PURGE_BATCH})`;
});

const livePage = Effect.fn("SpacesAgentAsks.page")(function* (pageId: C.SpacePageId) {
  const page = yield* getPageRow(pageId);
  if (page.trash_batch_id !== null || !(yield* Liveness.pageLive(page.page_id)))
    return yield* new C.SpaceNotFoundError({ entity: "page", id: pageId });
  return page;
});

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read, run } = rt;

  const prepareAgentAsk = Effect.fn("SpacesService.prepareAgentAsk")(function* (
    input: PrepareAgentAskInput,
  ) {
    const environmentId = yield* admit();
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* read(environmentId, () =>
      Effect.gen(function* () {
        yield* checkIds(input);
        const page = yield* livePage(input.pageId);
        let resolvedBlockId: C.SpaceBlockId | undefined;
        if (input.blockId !== undefined) {
          const resolved = yield* ReferenceStore.resolve({
            kind: "block",
            blockId: input.blockId,
          });
          if (
            (resolved.status !== "resolved" && resolved.status !== "merged") ||
            resolved.page.id !== page.page_id
          )
            return yield* new C.SpaceNotFoundError({ entity: "block", id: input.blockId });
          resolvedBlockId = resolved.blockId;
        }
        const stored = yield* findRequest(input.requestId);
        if (stored !== undefined && stored.page_id !== page.page_id)
          return yield* new C.SpaceValidationError({ reason: "invalid_input" });
        return {
          page: { id: page.page_id, spaceId: page.space_id, title: page.title },
          resolvedBlockId,
          existing: stored === undefined ? undefined : toSession(stored),
        };
      }),
    );
  });

  const recordAgentAsk = Effect.fn("SpacesService.recordAgentAsk")(function* (
    input: RecordAgentAskInput,
  ) {
    const environmentId = yield* admit();
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* run(environmentId, (meta) =>
      Effect.gen(function* () {
        yield* checkIds({
          environmentId: input.environmentId,
          requestId: input.requestId,
          pageId: input.pageId,
        });
        const sql = yield* SpacesSql.SpacesSql;
        const page = yield* getPageRow(input.pageId);
        yield* purgeAgentRequests(meta.observed_time_ms);
        yield* sql`INSERT INTO spaces_agent_requests (request_id, page_id, project_id, thread_id, run_id, created_at_ms)
          VALUES (${input.requestId}, ${page.page_id}, ${input.projectId}, ${input.threadId}, ${input.runId}, ${meta.observed_time_ms})
          ON CONFLICT (request_id) DO NOTHING`;
        const stored = yield* findRequest(input.requestId);
        if (stored === undefined)
          return yield* new C.SpaceValidationError({ reason: "invalid_input" });
        const session = toSession(stored);
        yield* PageSessions.note(page.page_id, session.threadId, "asked", meta.observed_time_ms);
        return session;
      }),
    );
  });

  return { prepareAgentAsk, recordAgentAsk };
};
