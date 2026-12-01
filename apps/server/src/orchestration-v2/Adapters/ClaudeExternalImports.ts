import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";

export interface ClaudeExternalImport {
  readonly path: string;
  readonly importedBy: string;
}

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const IMPORT_PATTERN = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g;
const MAX_IMPORT_DEPTH = 5;

// Claude Code reads @imports outside code blocks and code spans; HTML is close enough to text here.
function claudeImportReferences(markdown: string): ReadonlyArray<string> {
  let inFence = false;
  const prose: Array<string> = [];
  for (const line of markdown.split("\n")) {
    if (/^ {0,3}(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) prose.push(line.replace(/`[^`\n]*`/g, " "));
  }
  const references: Array<string> = [];
  for (const match of prose.join("\n").matchAll(IMPORT_PATTERN)) {
    const reference = (match[1] ?? "").split("#")[0]!.replaceAll("\\ ", " ");
    if (
      reference.startsWith("./") ||
      reference.startsWith("~/") ||
      (reference.startsWith("/") && reference !== "/") ||
      (/^[a-zA-Z0-9._-]/.test(reference) && !reference.startsWith("@"))
    ) {
      references.push(reference);
    }
  }
  return references;
}

/**
 * The @imports Claude Code skips because they lead outside `cwd` from a project or local
 * CLAUDE.md. Only its interactive TUI asks to allow them and records the answer for the project in
 * `.claude.json`; the SDK drops them silently. Empty once the person has answered there.
 */
export const findClaudeUnapprovedExternalImports = Effect.fn("findClaudeUnapprovedExternalImports")(
  function* (input: {
    readonly cwd: string;
    /** Claude's config directory; its CLAUDE.md is the user's and may import from anywhere. */
    readonly claudeHome: string;
    readonly accountConfigPath: string;
    readonly homeDirectory: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const isWithin = (child: string, parent: string) => {
      const relative = path.relative(parent, child);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    };
    const cwd = yield* fileSystem
      .realPath(input.cwd)
      .pipe(Effect.orElseSucceed(() => path.resolve(input.cwd)));

    const accountConfig = yield* fileSystem.readFileString(input.accountConfigPath).pipe(
      Effect.flatMap(decodeJson),
      Effect.orElseSucceed(() => undefined),
    );
    const projects = isRecord(accountConfig) ? accountConfig.projects : undefined;
    const checkoutRoot = yield* claudeLocalSettingsDirectory(cwd);
    const answered =
      isRecord(projects) &&
      Object.entries(projects).some(
        ([key, project]) =>
          isRecord(project) &&
          (project.hasClaudeMdExternalIncludesApproved === true ||
            project.hasClaudeMdExternalIncludesWarningShown === true) &&
          (isWithin(cwd, path.resolve(key)) || path.resolve(key) === checkoutRoot),
      );
    if (answered) return [];

    const isFile = (filePath: string) =>
      fileSystem.stat(filePath).pipe(
        Effect.map((info) => info.type === "File"),
        Effect.orElseSucceed(() => false),
      );
    const userMemory = path.join(path.resolve(input.claudeHome), "CLAUDE.md");
    const external = new Map<string, ClaudeExternalImport>();
    const visited = new Set<string>();
    const scan = Effect.fnUntraced(function* (
      file: string,
      depth: number,
    ): Effect.fn.Return<void, never, never> {
      if (visited.has(file) || depth > MAX_IMPORT_DEPTH) return;
      visited.add(file);
      const content = yield* fileSystem
        .readFileString(file)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (content === undefined) return;
      for (const reference of claudeImportReferences(content)) {
        const target = reference.startsWith("~/")
          ? path.join(input.homeDirectory, reference.slice(2))
          : path.resolve(path.dirname(file), reference);
        if (!(yield* isFile(target))) continue;
        if (isWithin(target, cwd)) yield* scan(target, depth + 1);
        else if (!external.has(target)) external.set(target, { path: target, importedBy: file });
      }
    });

    for (let directory = cwd; ; directory = path.dirname(directory)) {
      for (const name of ["CLAUDE.md", path.join(".claude", "CLAUDE.md"), "CLAUDE.local.md"]) {
        const file = path.join(directory, name);
        if (file === userMemory) continue;
        if (yield* isFile(file)) yield* scan(file, 0);
      }
      if (path.dirname(directory) === directory) break;
    }
    return [...external.values()];
  },
);

export function claudeExternalImportsNotice(imports: ReadonlyArray<ClaudeExternalImport>): string {
  const files = imports.map((entry) => entry.path).join(", ");
  return `Claude skipped CLAUDE.md imports from outside this project: ${files}. To allow them, run \`claude\` in this folder and accept "Allow external CLAUDE.md file imports?", then start a new thread.`;
}
