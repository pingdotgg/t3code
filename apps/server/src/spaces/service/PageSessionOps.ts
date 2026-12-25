import type { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as PageSessions from "../PageSessions.ts";
import { checkIds, getPageRow, isServiceError, strict, validateRaw } from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeInput = Schema.decodeUnknownEffect(C.SpacePageSessionsInput, strict);

export interface RecordPageReferencesInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pageIds: readonly C.SpacePageId[];
}

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read, run } = rt;

  const listPageSessions = Effect.fn("SpacesService.listPageSessions")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeInput),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* read(environmentId, () =>
      Effect.gen(function* () {
        yield* checkIds(input);
        if ("pageId" in input) yield* getPageRow(input.pageId);
        return yield* PageSessions.list(input);
      }),
    );
  });

  const recordPageReferences = Effect.fn("SpacesService.recordPageReferences")(function* (
    input: RecordPageReferencesInput,
  ) {
    const environmentId = yield* admit();
    yield* checkEnvironment(environmentId, input.environmentId);
    const pageIds = [...new Set(input.pageIds)].slice(0, PageSessions.PAGE_REFERENCES_MAX);
    if (pageIds.length === 0) return;
    yield* run(environmentId, (meta) =>
      Effect.gen(function* () {
        yield* checkIds({ threadId: input.threadId });
        for (const pageId of pageIds) {
          yield* checkIds({ pageId });
          yield* PageSessions.note(pageId, input.threadId, "referenced", meta.observed_time_ms);
        }
      }),
    );
  });

  return { listPageSessions, recordPageReferences };
};
