import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsAbsolutePath, newProjectFolderName } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

const MAX_NAMED_FOLDER_ATTEMPTS = 100;

const ICON_BACKGROUNDS = [
  "#dc2626",
  "#ea580c",
  "#d97706",
  "#16a34a",
  "#059669",
  "#0d9488",
  "#0891b2",
  "#0284c7",
  "#2563eb",
  "#4f46e5",
  "#7c3aed",
  "#9333ea",
  "#c026d3",
  "#db2777",
  "#e11d48",
] as const;

// The spawner checks cwd before spawning, so NotFound from spawn itself means a missing executable.
const isMissingExecutable = (cause: unknown) =>
  PlatformError.isPlatformError(cause) &&
  cause.reason._tag === "NotFound" &&
  cause.reason.method === "spawn";

const isGitCommandError = Schema.is(GitCommandError);

export class NamedProjectFolderError extends Schema.TaggedError<NamedProjectFolderError>()(
  "NamedProjectFolderError",
  {
    folder: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.detail !== undefined) return this.detail;
    return isGitCommandError(this.cause) && isMissingExecutable(this.cause.cause)
      ? "Git isn't installed on this machine. Install Git to create a project."
      : "Failed to create the project folder.";
  }
}

export class NamedProjectCreateError extends Schema.TaggedError<NamedProjectCreateError>()(
  "NamedProjectCreateError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the project.";
  }
}

export type NamedProjectError = NamedProjectFolderError | NamedProjectCreateError;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// ProjectFaviconResolver finds assets/icon.svg on every clone.
export function namedProjectIconSvg(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const initials =
    words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] ?? "")
      .join("")
      .toUpperCase() ||
    Array.from(name.trim())[0] ||
    "?";
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  const background = ICON_BACKGROUNDS[hash % ICON_BACKGROUNDS.length];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`,
    `  <rect width="64" height="64" rx="14" fill="${background}"/>`,
    `  <text x="32" y="32" dy="0.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="${initials.length > 1 ? 26 : 32}" font-weight="600" fill="#ffffff">${escapeXml(initials)}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}

export function namedProjectReadme(name: string): string {
  return [
    `<img src="assets/icon.svg" width="64" height="64" alt="">`,
    "",
    `# ${name}`,
    "",
    "Created in AgentVela.",
    "",
  ].join("\n");
}

export function describeCommitFailure(stderr: string): string {
  if (/identity unknown|tell me who you are|no (name|email) was given/i.test(stderr)) {
    return "Git has no name or email on this machine. Set user.name and user.email, then commit.";
  }
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "Git could not make the first commit.";
}

export function defaultNamedProjectsRoot(baseDir: string, path: Path.Path): string {
  return path.resolve(baseDir, "projects");
}

/** Null when a non-empty setting does not resolve to an absolute path for this host OS. */
function resolveConfiguredNamedProjectsDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
  isWindows: boolean,
): string | null {
  const trimmed = setting.trim();
  if (trimmed === "") return defaultDir;
  if (!isWindows && (isWindowsAbsolutePath(trimmed) || trimmed.startsWith("~\\"))) {
    return null;
  }
  if (isWindows && trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return null;
  }
  if (trimmed === "~") return path.resolve(home);
  if (trimmed.startsWith("~/") || (isWindows && trimmed.startsWith("~\\"))) {
    const relativeSegments = trimmed.slice(2).split(isWindows ? /[/\\]+/ : /\/+/);
    return path.resolve(home, ...relativeSegments.filter(Boolean));
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
}

export const resolveHostNamedProjectsRoot = (
  newProjectsDirectory: string,
  baseDir: string,
  path: Path.Path,
) =>
  Effect.all([HostProcess.HomeDirectory, HostProcess.isWindows]).pipe(
    Effect.map(([home, isWindows]) => {
      const fallback = defaultNamedProjectsRoot(baseDir, path);
      return (
        resolveConfiguredNamedProjectsDirectory(
          newProjectsDirectory,
          fallback,
          path,
          home,
          isWindows,
        ) ?? fallback
      );
    }),
  );

const requireConfiguredNamedProjectsDirectory = Effect.fn(
  "ManagedProjectFolders.requireConfiguredNamedProjectsDirectory",
)(function* <E>(
  defaultProjectsRoot: string,
  readSettings: Effect.Effect<{ readonly newProjectsDirectory: string }, E>,
  path: Path.Path,
) {
  const [settings, home, isWindows] = yield* Effect.all([
    readSettings.pipe(Effect.orElseSucceed(() => ({ newProjectsDirectory: "" }))),
    HostProcess.HomeDirectory,
    HostProcess.isWindows,
  ]);
  const activeRoot = resolveConfiguredNamedProjectsDirectory(
    settings.newProjectsDirectory,
    defaultProjectsRoot,
    path,
    home,
    isWindows,
  );
  if (activeRoot !== null) return activeRoot;
  const detail = `Configured new projects directory "${settings.newProjectsDirectory}" is not supported on this machine.`;
  return yield* new NamedProjectFolderError({
    folder: settings.newProjectsDirectory,
    detail,
    cause: detail,
  });
});

export const claimNamedProjectFolder = Effect.fn("ManagedProjectFolders.claimNamedFolder")(
  function* <E>(input: {
    readonly name: string;
    readonly defaultProjectsRoot: string;
    readonly readSettings: Effect.Effect<{ readonly newProjectsDirectory: string }, E>;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly claimFreeFolder: (
      folderFor: (attempt: number) => Effect.Effect<Option.Option<string>, NamedProjectFolderError>,
      onError: (folder: string, cause: PlatformError.PlatformError) => NamedProjectFolderError,
    ) => Effect.Effect<Option.Option<string>, NamedProjectFolderError>;
  }) {
    const activeRoot = yield* requireConfiguredNamedProjectsDirectory(
      input.defaultProjectsRoot,
      input.readSettings,
      input.path,
    );
    yield* input.fileSystem
      .makeDirectory(activeRoot, { recursive: true })
      .pipe(Effect.mapError((cause) => new NamedProjectFolderError({ folder: activeRoot, cause })));
    const folderName = newProjectFolderName(input.name);
    const claimed = yield* input.claimFreeFolder(
      (attempt) =>
        Effect.succeed(
          attempt > MAX_NAMED_FOLDER_ATTEMPTS
            ? Option.none()
            : Option.some(
                input.path.join(
                  activeRoot,
                  attempt === 1 ? folderName : `${folderName}-${attempt}`,
                ),
              ),
        ),
      (folder, cause) => new NamedProjectFolderError({ folder, cause }),
    );
    if (Option.isSome(claimed)) return claimed.value;
    return yield* new NamedProjectFolderError({
      folder: input.path.join(activeRoot, folderName),
      cause: `Every folder name for "${folderName}" is taken.`,
    });
  },
);
