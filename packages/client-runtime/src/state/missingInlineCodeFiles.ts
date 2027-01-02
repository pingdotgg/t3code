import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FILESYSTEM_METADATA_PATH_MAX_LENGTH,
  type FilesystemEntryMetadata,
} from "@t3tools/contracts/filesystem";
import {
  extractInlineCodeSpans,
  inlineCodeHostPath,
  mayHaveHostPathInlineCode,
} from "@t3tools/shared/markdownLinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

export interface MissingInlineCodeFilesTarget {
  readonly environmentId: EnvironmentId;
  /** The thread whose agent may create the files. */
  readonly threadId?: ThreadId | undefined;
  readonly cwd?: string | undefined;
  readonly homeDirectory: string | undefined;
  /** The host's capability; on `false` a drive path is code already, so it is not checked. */
  readonly windowsDrivePaths: boolean | undefined;
  /** The inline code spans of the text, as written. */
  readonly spans: ReadonlyArray<string>;
}

interface HostPathSpan {
  readonly span: string;
  readonly path: string;
}

const NONE: ReadonlySet<string> = new Set();
const NONE_ATOM = Atom.make(NONE).pipe(
  Atom.withLabel("environment-data:filesystem:missing-inline-code-files:none"),
);

/**
 * The inline code spans whose file the environment cannot find or read, so opening them fails. A
 * path with no answer yet is not in the set, so its link stays. A path with an answer keeps it
 * while it is checked again, so its link does not flicker.
 */
export function createMissingInlineCodeFilesAtom<E>(
  fileMetadata: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly path: string; readonly threadId?: ThreadId };
  }) => Atom.Atom<AsyncResult.AsyncResult<FilesystemEntryMetadata | null, E>>,
  recheckMissing: (
    environmentId: EnvironmentId,
    threadId: ThreadId | null,
    path: string,
  ) => Atom.Atom<unknown>,
) {
  const family = Atom.family((key: string) => {
    const [environmentId, threadId, files] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId | null,
      ReadonlyArray<HostPathSpan>,
    ];
    return Atom.make((get): ReadonlySet<string> => {
      const missing = files.filter(({ path }) =>
        Option.contains(
          AsyncResult.value(
            get(fileMetadata({ environmentId, input: { path, ...(threadId && { threadId }) } })),
          ),
          null,
        ),
      );
      for (const { path } of missing) get(recheckMissing(environmentId, threadId, path));
      return missing.length === 0 ? NONE : new Set(missing.map(({ span }) => span));
    }).pipe(
      Atom.withEquality<ReadonlySet<string>>(
        (a, b) => a.size === b.size && [...a].every((span) => b.has(span)),
      ),
      Atom.withLabel("environment-data:filesystem:missing-inline-code-files"),
    );
  });
  return (target: MissingInlineCodeFilesTarget | null): Atom.Atom<ReadonlySet<string>> => {
    if (target === null) return NONE_ATOM;
    const files = [...new Set(target.spans.map((span) => span.trim()))].flatMap((span) => {
      const path = inlineCodeHostPath(span, target);
      return path === null || path.length > FILESYSTEM_METADATA_PATH_MAX_LENGTH
        ? []
        : [{ span, path } satisfies HostPathSpan];
    });
    return files.length === 0
      ? NONE_ATOM
      : family(JSON.stringify([target.environmentId, target.threadId ?? null, files]));
  };
}

const NO_SPANS: ReadonlyArray<string> = [];
const foldSpans = createMarkdownBlockFold(
  (block) => extractInlineCodeSpans(block),
  (blocks) => blocks.flat(),
);

/** `spans` for a renderer that does not collect them: a streamed reply rescans only its open block. */
export function hostPathInlineCodeSpans(markdown: string): ReadonlyArray<string> {
  if (!mayHaveHostPathInlineCode(markdown)) return NO_SPANS;
  const blocks = foldSpans(markdown);
  const spans =
    blocks === null
      ? extractInlineCodeSpans(markdown)
      : [...blocks.finished, ...extractInlineCodeSpans(blocks.tail)];
  return spans.filter((span) => mayHaveHostPathInlineCode(`\`${span}`));
}
