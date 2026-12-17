import * as Schema from "effect/Schema";
import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const EditorLaunchStyle = Schema.Literals(["direct-path", "goto", "line-column"]);
export type EditorLaunchStyle = typeof EditorLaunchStyle.Type;

export type EditorDefinition = {
  readonly id: string;
  readonly label: string;
  readonly commands: readonly [string, ...string[]] | null;
  readonly baseArgs?: readonly string[];
  readonly installNames?: readonly string[];
  readonly launchStyle: EditorLaunchStyle;
  readonly remoteScheme?: string;
  readonly jetbrainsProductCode?: string;
};

export const EDITORS = [
  {
    id: "cursor",
    label: "Cursor",
    commands: ["cursor"],
    // File and workspace opens must target the IDE even when the Agents Window is active.
    baseArgs: ["--classic"],
    launchStyle: "goto",
    remoteScheme: "cursor",
  },
  { id: "trae", label: "Trae", commands: ["trae"], launchStyle: "goto" },
  { id: "kiro", label: "Kiro", commands: ["kiro"], baseArgs: ["ide"], launchStyle: "goto" },
  {
    id: "vscode",
    label: "VS Code",
    commands: ["code"],
    launchStyle: "goto",
    remoteScheme: "vscode",
  },
  {
    id: "vscode-insiders",
    label: "VS Code Insiders",
    commands: ["code-insiders"],
    launchStyle: "goto",
    remoteScheme: "vscode-insiders",
  },
  {
    id: "vscodium",
    label: "VSCodium",
    commands: ["codium"],
    launchStyle: "goto",
    remoteScheme: "vscodium",
  },
  {
    id: "zed",
    label: "Zed",
    commands: ["zed", "zeditor"],
    launchStyle: "direct-path",
    remoteScheme: "zed",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    // The IDE ships antigravity-ide; agy is the standalone CLI.
    commands: ["antigravity-ide", "agy-ide"],
    launchStyle: "goto",
  },
  {
    id: "idea",
    label: "IntelliJ IDEA",
    commands: ["idea"],
    launchStyle: "line-column",
    jetbrainsProductCode: "IU",
  },
  {
    id: "aqua",
    label: "Aqua",
    commands: ["aqua"],
    launchStyle: "line-column",
    jetbrainsProductCode: "QA",
  },
  {
    id: "clion",
    label: "CLion",
    commands: ["clion"],
    launchStyle: "line-column",
    jetbrainsProductCode: "CL",
  },
  {
    id: "datagrip",
    label: "DataGrip",
    commands: ["datagrip"],
    launchStyle: "line-column",
    jetbrainsProductCode: "DB",
  },
  {
    id: "dataspell",
    label: "DataSpell",
    commands: ["dataspell"],
    launchStyle: "line-column",
    jetbrainsProductCode: "DS",
  },
  {
    id: "goland",
    label: "GoLand",
    commands: ["goland"],
    launchStyle: "line-column",
    jetbrainsProductCode: "GO",
  },
  {
    id: "phpstorm",
    label: "PhpStorm",
    commands: ["phpstorm"],
    launchStyle: "line-column",
    jetbrainsProductCode: "PS",
  },
  {
    id: "pycharm",
    label: "PyCharm",
    commands: ["pycharm"],
    launchStyle: "line-column",
    jetbrainsProductCode: "PY",
  },
  {
    id: "rider",
    label: "Rider",
    commands: ["rider"],
    launchStyle: "line-column",
    jetbrainsProductCode: "RD",
  },
  {
    id: "rubymine",
    label: "RubyMine",
    commands: ["rubymine"],
    launchStyle: "line-column",
    jetbrainsProductCode: "RM",
  },
  {
    id: "rustrover",
    label: "RustRover",
    commands: ["rustrover"],
    launchStyle: "line-column",
    jetbrainsProductCode: "RR",
  },
  {
    id: "webstorm",
    label: "WebStorm",
    commands: ["webstorm"],
    launchStyle: "line-column",
    jetbrainsProductCode: "WS",
  },
  { id: "file-manager", label: "File Manager", commands: null, launchStyle: "direct-path" },
  { id: "devin", label: "Devin", commands: ["devin-desktop"], launchStyle: "goto" },
] as const satisfies ReadonlyArray<EditorDefinition>;

export const BUILT_IN_EDITOR_IDS = EDITORS.map((editor) => editor.id);

export const BuiltInEditorId = Schema.Literals(BUILT_IN_EDITOR_IDS);
export type BuiltInEditorId = typeof BuiltInEditorId.Type;

const BUILT_IN_EDITOR_ID_SET: ReadonlySet<string> = new Set(BUILT_IN_EDITOR_IDS);

export const isBuiltInEditorId = (id: string): id is BuiltInEditorId =>
  BUILT_IN_EDITOR_ID_SET.has(id);

const EDITOR_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const EditorId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(EDITOR_ID_PATTERN),
);
export type EditorId = typeof EditorId.Type;

export interface ExternalEditorDescriptor {
  readonly id: EditorId;
  readonly label: string;
  readonly commands: readonly [string, ...string[]] | null;
  readonly baseArgs?: readonly string[];
  readonly installNames?: readonly string[];
  readonly launchStyle: EditorLaunchStyle;
  readonly remoteScheme?: string;
  readonly jetbrainsProductCode?: string;
  readonly pluginId?: string;
  readonly iconRelativePath?: string;
}

export const mergeExternalEditors = (
  extraEditors: ReadonlyArray<ExternalEditorDescriptor> = [],
): ReadonlyArray<ExternalEditorDescriptor> => {
  if (extraEditors.length === 0) {
    return EDITORS;
  }
  const seen = new Set<string>(BUILT_IN_EDITOR_IDS);
  const merged: Array<ExternalEditorDescriptor> = [...EDITORS];
  for (const editor of extraEditors) {
    if (seen.has(editor.id)) {
      continue;
    }
    seen.add(editor.id);
    merged.push(editor);
  }
  return merged;
};

export const FileManagerRevealKind = Schema.Literals(["finder", "file-explorer", "files"]);
export type FileManagerRevealKind = typeof FileManagerRevealKind.Type;

export const LaunchEditorInput = Schema.Struct({
  /** Untrimmed: file names may start or end with spaces. */
  cwd: Schema.NonEmptyString,
  editor: EditorId,
  /** When present, cwd is an exact path; {} opens it without a position. Omit for diagnostic suffix parsing. */
  position: Schema.optional(
    Schema.Struct({
      line: Schema.optional(PositiveInt),
      column: Schema.optional(PositiveInt),
    }),
  ),
  /** Workspace the target belongs to; JetBrains IDEs open positioned files in this project. */
  projectRoot: Schema.optional(TrimmedNonEmptyString),
  /** Only for file-manager; requires the server's shellRevealInFileManager capability. */
  reveal: Schema.optional(Schema.Boolean),
});
export type LaunchEditorInput = typeof LaunchEditorInput.Type;

const remoteSchemeOf = (editor: ExternalEditorDescriptor): string | undefined =>
  editor.remoteScheme ?? (editor.jetbrainsProductCode === undefined ? undefined : "jetbrains");

export const REMOTE_CAPABLE_EDITOR_IDS: ReadonlyArray<EditorId> = EDITORS.flatMap((editor) =>
  remoteSchemeOf(editor) !== undefined ? [editor.id] : [],
);

export const remoteSchemeForEditor = (
  editorOrId: EditorId | ExternalEditorDescriptor,
  editors: ReadonlyArray<ExternalEditorDescriptor> = EDITORS,
): string | undefined => {
  const editor =
    typeof editorOrId === "string"
      ? editors.find((candidate) => candidate.id === editorOrId)
      : editorOrId;
  return editor === undefined ? undefined : remoteSchemeOf(editor);
};

// `goto` editors share VS Code's `file:line:col` addressing, so their remote schemes also open
// a local file as `<scheme>://file/<absolute path>[:line[:col]]`. Zed and JetBrains differ.
export const localFileLinkSchemes = (
  editors: ReadonlyArray<ExternalEditorDescriptor> = EDITORS,
): ReadonlyArray<string> =>
  Array.from(
    new Set(
      editors.flatMap((editor) =>
        editor.launchStyle === "goto" && editor.remoteScheme !== undefined
          ? [editor.remoteScheme]
          : [],
      ),
    ),
  );

export const LOCAL_FILE_LINK_SCHEMES: ReadonlyArray<string> = localFileLinkSchemes();

export const isLocalEditorFileUrl = (
  url: URL,
  editors?: ReadonlyArray<ExternalEditorDescriptor>,
): boolean => {
  const schemes = editors === undefined ? LOCAL_FILE_LINK_SCHEMES : localFileLinkSchemes(editors);
  return (
    schemes.includes(url.protocol.slice(0, -1)) &&
    url.host === "file" &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.pathname.length > 1
  );
};

export const buildRemoteOpenUrl = (input: {
  readonly editor: EditorId | ExternalEditorDescriptor;
  readonly host: string;
  readonly username?: string;
  readonly absolutePath: string;
  readonly isFile?: boolean;
  readonly editors?: ReadonlyArray<ExternalEditorDescriptor>;
}): string | undefined => {
  const editorList: ReadonlyArray<ExternalEditorDescriptor> = input.editors ?? EDITORS;
  const editor: ExternalEditorDescriptor | undefined =
    typeof input.editor === "string"
      ? editorList.find((candidate) => candidate.id === input.editor)
      : input.editor;
  if (editor === undefined) {
    return undefined;
  }
  const scheme = remoteSchemeOf(editor);
  if (scheme === undefined) {
    return undefined;
  }
  if (editor.jetbrainsProductCode !== undefined) {
    const params = new URLSearchParams({
      h: input.host,
      launchIde: "true",
      ideHint: editor.jetbrainsProductCode,
      projectHint: input.absolutePath.replaceAll("\\", "/"),
    });
    if (input.username !== undefined) {
      params.set("u", input.username);
    }
    return `${scheme}://gateway/ssh/environment?${params.toString()}`;
  }
  // Windows server paths (`C:\...`) appear as `/C:/...` in vscode-remote URIs.
  const posixPath = input.absolutePath.replaceAll("\\", "/");
  const rootedPath = posixPath.startsWith("/") ? posixPath : `/${posixPath}`;
  const encodedHost = encodeURIComponent(input.host);
  if (editor.id === "zed") {
    // Zed roots paths on the system drive, so omit the Windows drive prefix.
    const zedPath = /^[Cc]:[\\/]/.test(input.absolutePath) ? rootedPath.slice(3) : rootedPath;
    const encodedZedPath = zedPath.split("/").map(encodeURIComponent).join("/");
    // Zed reads this segment as ssh URL userinfo, so the `@` stays literal.
    const zedDestination =
      input.username === undefined
        ? encodedHost
        : `${encodeURIComponent(input.username)}@${encodedHost}`;
    return `${scheme}://ssh/${zedDestination}${encodedZedPath}`;
  }
  const encodedPath = rootedPath.split("/").map(encodeURIComponent).join("/");
  const plainDestination =
    input.username === undefined ? input.host : `${input.username}@${input.host}`;
  // Remote-SSH splits the decoded authority on "+", so a destination containing one must use its
  // hex-encoded JSON form instead.
  const destination = plainDestination.includes("+")
    ? Array.from(
        new TextEncoder().encode(JSON.stringify({ hostName: input.host, user: input.username })),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("")
    : plainDestination;
  // VS Code opens a bare vscode-remote path as a folder; a trailing position makes it open the file.
  // Without windowId=_blank, a folder link replaces the user's last active window.
  return `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(destination)}${encodedPath}${input.isFile ? ":1:1" : "?windowId=_blank"}`;
};

export const RemoteOpenTargetKind = Schema.Literals(["tailscale", "mdns"]);
export type RemoteOpenTargetKind = typeof RemoteOpenTargetKind.Type;

export const RemoteOpenTarget = Schema.Struct({
  kind: RemoteOpenTargetKind,
  host: TrimmedNonEmptyString,
  username: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RemoteOpenTarget = typeof RemoteOpenTarget.Type;

export class ExternalLauncherUnknownEditorError extends Schema.TaggedError<ExternalLauncherUnknownEditorError>()(
  "ExternalLauncherUnknownEditorError",
  {
    editor: Schema.String,
  },
) {
  override get message(): string {
    return `Unknown editor: ${this.editor}`;
  }
}

export class ExternalLauncherUnsupportedEditorError extends Schema.TaggedError<ExternalLauncherUnsupportedEditorError>()(
  "ExternalLauncherUnsupportedEditorError",
  {
    editor: EditorId,
  },
) {
  override get message(): string {
    return `Unsupported editor: ${this.editor}`;
  }
}

export class ExternalLauncherCommandNotFoundError extends Schema.TaggedError<ExternalLauncherCommandNotFoundError>()(
  "ExternalLauncherCommandNotFoundError",
  {
    editor: EditorId,
    command: Schema.String,
  },
) {
  override get message(): string {
    return `Editor command not found: ${this.command}`;
  }
}

export class ExternalLauncherUnsupportedTargetError extends Schema.TaggedError<ExternalLauncherUnsupportedTargetError>()(
  "ExternalLauncherUnsupportedTargetError",
  {
    editor: EditorId,
  },
) {
  override get message(): string {
    return `${this.editor} cannot open a path containing line breaks or double quotes`;
  }
}

export class ExternalLauncherRevealTargetMissingError extends Schema.TaggedError<ExternalLauncherRevealTargetMissingError>()(
  "ExternalLauncherRevealTargetMissingError",
  {
    editor: EditorId,
    target: Schema.String,
  },
) {
  override get message(): string {
    return `No file or folder exists at ${this.target}`;
  }
}

export class ExternalLauncherNoDesktopSessionError extends Schema.TaggedError<ExternalLauncherNoDesktopSessionError>()(
  "ExternalLauncherNoDesktopSessionError",
  {
    editor: EditorId,
    target: Schema.String,
  },
) {
  override get message(): string {
    return "File Explorer cannot open because the T3 Code server runs outside the Windows desktop session";
  }
}

const ExternalLauncherSpawnFields = {
  command: Schema.String,
  args: Schema.Array(Schema.String),
  cause: Schema.Defect(),
};

export class ExternalLauncherBrowserSpawnError extends Schema.TaggedError<ExternalLauncherBrowserSpawnError>()(
  "ExternalLauncherBrowserSpawnError",
  {
    ...ExternalLauncherSpawnFields,
    target: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to launch browser target '${this.target}' with '${[this.command, ...this.args].join(" ")}'`;
  }
}

export class ExternalLauncherEditorSpawnError extends Schema.TaggedError<ExternalLauncherEditorSpawnError>()(
  "ExternalLauncherEditorSpawnError",
  {
    ...ExternalLauncherSpawnFields,
    editor: EditorId,
    target: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to launch '${this.target}' in ${this.editor} with '${[this.command, ...this.args].join(" ")}'`;
  }
}

export const ExternalLauncherError = Schema.Union([
  ExternalLauncherUnknownEditorError,
  ExternalLauncherUnsupportedEditorError,
  ExternalLauncherCommandNotFoundError,
  ExternalLauncherUnsupportedTargetError,
  ExternalLauncherRevealTargetMissingError,
  ExternalLauncherNoDesktopSessionError,
  ExternalLauncherBrowserSpawnError,
  ExternalLauncherEditorSpawnError,
]);
export type ExternalLauncherError = typeof ExternalLauncherError.Type;
