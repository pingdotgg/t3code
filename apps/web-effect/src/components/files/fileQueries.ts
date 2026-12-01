import { Query } from "@effect/ui";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as FilesApi from "../../services/FilesApi.ts";

// Folder listings and file reads, cached for 30 seconds as apps/web's project queries are, so a
// reopened Files tab or file shows at once and revalidates behind it.

export class ListDirectoryQuery extends Query.Service<ListDirectoryQuery>()(
  "t3/files/ListDirectory",
  {
    args: { cwd: Schema.String, directoryPath: Schema.String },
    success: FilesApi.WorkspaceEntryList,
    error: FilesApi.FilesRequestError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return (input) => files.listEntries(input);
    }),
  );
}

export class ReadFileQuery extends Query.Service<ReadFileQuery>()("t3/files/ReadFile", {
  args: { cwd: Schema.String, relativePath: Schema.String },
  success: FilesApi.WorkspaceFileContents,
  error: FilesApi.FilesRequestError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return (input) => files.readFile(input);
    }),
  );
}

export const layer = Layer.merge(ListDirectoryQuery.layer, ReadFileQuery.layer);
export type FileQueries = ListDirectoryQuery | ReadFileQuery;
