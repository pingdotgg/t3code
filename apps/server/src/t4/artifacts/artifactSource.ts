import { ARTIFACT_MAX_BYTES } from "@t3tools/contracts/artifacts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { openMediaFile } from "../../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { artifactError } from "./artifactError.ts";
import { bundlePage, MAX_PAGE_BYTES } from "./bundlePage.ts";

const PAGE = /\.html?$/i;
const MIB = 1024 * 1024;

export interface ArtifactSourceInput {
  readonly path: string;
  /** The thread's folder, which relative paths start from. */
  readonly root: string | undefined;
  /** Refuses files outside `root`, links included, for an agent that asks before it reads. */
  readonly confined: boolean;
}

export interface ArtifactSource {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  /** The file's real path, which names it when it is published again. */
  readonly sourcePath: string;
  /** Local files a page loads that could not be packed into it. */
  readonly missing: ReadonlyArray<string>;
}

/** Reads a file to keep as an artifact. The server's own secrets and databases are never read. */
export const readArtifactSource = Effect.fn("readArtifactSource")(function* (
  input: ArtifactSourceInput,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const expanded = expandHomePath(input.path, yield* HostProcess.HomeDirectory);
  const requested =
    path.isAbsolute(expanded) || input.root === undefined
      ? expanded
      : path.resolve(input.root, expanded);
  if (!path.isAbsolute(requested) || isNetworkPath(requested)) {
    return yield* artifactError("invalid", "Pass the file's absolute path on this machine.");
  }
  const sourcePath = yield* fileSystem
    .realPath(requested)
    .pipe(
      Effect.mapError(() =>
        artifactError("not_found", `${input.path} does not exist. Write the file first.`),
      ),
    );
  if (input.confined) {
    const root =
      input.root === undefined
        ? undefined
        : yield* fileSystem.realPath(input.root).pipe(Effect.orElseSucceed(() => undefined));
    if (root === undefined || !isWithinRoot(path, sourcePath, root)) {
      return yield* artifactError(
        "invalid",
        "This thread asks before reading files, so it can only publish files in its own project folder. Write the file there, or pass content.",
      );
    }
  }
  if (yield* isServerInternalPath(sourcePath)) {
    return yield* artifactError("invalid", "That file belongs to the server.");
  }
  const unreadable = () => artifactError("invalid", `${input.path} could not be read.`);
  const bytes = yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* openMediaFile(sourcePath);
      // A second hard link could give a file from anywhere a harmless name.
      if (file === null || file.info.nlink !== 1n) return null;
      if (file.info.size > BigInt(ARTIFACT_MAX_BYTES)) return "too large" as const;
      return yield* Effect.tryPromise({ try: () => file.handle.readFile(), catch: unreadable });
    }),
  ).pipe(Effect.mapError(unreadable));
  if (bytes === null) {
    return yield* artifactError("invalid", `${input.path} is not a regular file.`);
  }
  if (bytes === "too large") {
    return yield* artifactError(
      "invalid",
      `${input.path} is over ${ARTIFACT_MAX_BYTES / MIB} MB, the most an artifact can hold.`,
    );
  }
  const source = { fileName: path.basename(requested), bytes, sourcePath };
  if (!PAGE.test(source.fileName)) return { ...source, missing: [] } satisfies ArtifactSource;
  const page = yield* bundlePage({
    html: new TextDecoder().decode(bytes),
    pagePath: sourcePath,
    root: input.root,
  });
  if (page.tooLarge) {
    return yield* artifactError(
      "invalid",
      `With its local files packed in, the page is over ${MAX_PAGE_BYTES / MIB} MB. Use smaller images.`,
    );
  }
  return {
    ...source,
    bytes: new TextEncoder().encode(page.html),
    missing: page.missing,
  } satisfies ArtifactSource;
});
