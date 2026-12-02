import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import {
  CANVAS_FOLDER,
  CANVAS_INDEX_FILE,
  type CanvasFrame,
  isCanvasFrameFile,
  layoutCanvasFrames,
  parseCanvasIndex,
} from "@t3tools/shared/canvas";
import * as Effect from "effect/Effect";
import { Atom, type AsyncResult } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { revisionedQuery } from "./revisionedQuery.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";

const canvasDirectory = `${CANVAS_FOLDER}/`;
const indexPath = `${canvasDirectory}${CANVAS_INDEX_FILE}`;

export type CanvasIndexError = "invalid" | "truncated" | "unreadable";

export interface CanvasBoard {
  readonly frames: ReadonlyArray<CanvasFrame>;
  readonly indexError: CanvasIndexError | null;
  readonly hiddenFrameCount: number;
}

export type CanvasBoardState =
  | { readonly kind: "no-working-folder" }
  | { readonly kind: "loading" }
  | { readonly kind: "failure" }
  | ({ readonly kind: "empty" | "ready" } & CanvasBoard);

export interface CanvasBoardTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null | undefined;
  readonly workspaceMutationId: string | null;
}

const noWorkingFolder = Atom.make<CanvasBoardState>({ kind: "no-working-folder" });
const loading: CanvasBoardState = { kind: "loading" };
const failure: CanvasBoardState = { kind: "failure" };

const loadCanvasBoard = Effect.fn("Canvas.loadBoard")(function* ({ cwd }: { cwd: string }) {
  const { entries } = yield* request(WS_METHODS.projectsListEntries, {
    cwd,
    directoryPath: CANVAS_FOLDER,
  }).pipe(
    Effect.catchTags({
      ProjectListEntriesError: (error) => {
        if (error.failure !== "directory_list_failed" && error.failure !== undefined)
          return Effect.fail(error);
        return request(WS_METHODS.projectsListEntries, { cwd, directoryPath: "" }).pipe(
          Effect.flatMap((root) =>
            root.truncated || root.entries.some((entry) => entry.path === CANVAS_FOLDER)
              ? Effect.fail(error)
              : Effect.succeed({ entries: [], truncated: false }),
          ),
        );
      },
    }),
  );
  const files = entries.flatMap((entry) => {
    if (entry.kind !== "file" || !entry.path.startsWith(canvasDirectory)) return [];
    const file = entry.path.slice(canvasDirectory.length);
    return isCanvasFrameFile(file) ? [file] : [];
  });
  const indexResult = entries.some((entry) => entry.path === indexPath)
    ? yield* request(WS_METHODS.projectsReadFile, {
        cwd,
        relativePath: indexPath,
        allowMissing: true,
      }).pipe(
        Effect.map(({ contents, exists, truncated, readOnly }) =>
          truncated
            ? ("truncated" as const)
            : readOnly
              ? ("unreadable" as const)
              : parseCanvasIndex(exists === false ? null : contents),
        ),
        Effect.orElseSucceed(() => "unreadable" as const),
      )
    : parseCanvasIndex(null);
  const indexError: CanvasIndexError | null =
    typeof indexResult === "string" ? indexResult : indexResult.error ? "invalid" : null;
  const frames = layoutCanvasFrames(
    files,
    typeof indexResult === "string" ? parseCanvasIndex(null) : indexResult,
  );
  return {
    kind: frames.length > 0 ? "ready" : "empty",
    frames,
    indexError,
    hiddenFrameCount: files.length - frames.length,
  } satisfies CanvasBoardState;
});

export function createCanvasBoardAtom<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const query = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:canvas:board",
    staleTimeMs: 0,
    execute: loadCanvasBoard,
  });
  const states = new WeakMap<
    Atom.Atom<AsyncResult.AsyncResult<CanvasBoardState, unknown>>,
    Atom.Atom<CanvasBoardState>
  >();
  return ({
    environmentId,
    cwd,
    workspaceMutationId,
  }: CanvasBoardTarget): Atom.Atom<CanvasBoardState> => {
    if (!cwd) return noWorkingFolder;
    const source = revisionedQuery(query({ environmentId, input: { cwd } }), workspaceMutationId);
    const existing = states.get(source);
    if (existing) return existing;
    const state = Atom.map(source, (result) =>
      result._tag === "Success" ? result.value : result.waiting ? loading : failure,
    );
    states.set(source, state);
    return state;
  };
}
