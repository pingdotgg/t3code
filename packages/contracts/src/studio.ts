import * as Schema from "effect/Schema";

/**
 * Studio hosts the web builds of storytold's Craft apps (Apache-2.0 / MIT). The environment server
 * serves each build sandboxed (opaque origin), and a relay it injects carries the app's host
 * messages and page API to the Hub over postMessage (docs/internals/21_studio.md).
 */
const STUDIO_APP_IDS = [
  "photocraft",
  "vectorcraft",
  "figcraft",
  "filmcraft",
  "soundcraft",
  "pdfcraft",
] as const;

export const StudioAppId = Schema.Literals(STUDIO_APP_IDS);
export type StudioAppId = typeof StudioAppId.Type;

export interface StudioApp {
  readonly id: StudioAppId;
  readonly name: string;
  readonly summary: string;
  /** The upstream release mirrored as `<id>-web-<version>.zip`. */
  readonly version: string;
  /** Lowercase, without the dot. The first is the app's own document format. */
  readonly extensions: ReadonlyArray<string>;
  /**
   * Extensions the app adds to the open document through its host `open` (as a dropped file would)
   * instead of replacing it. Lowercase, without the dot.
   */
  readonly importExtensions: ReadonlyArray<string>;
  /** Query flags the build needs, such as FigCraft's `control`, which turns on its page API. */
  readonly urlFlags?: ReadonlyArray<string>;
  /**
   * Name endings of instrument pack assets the app adds through its host `open`. Only verified
   * packs take this path: a workspace `.zip` is no instrument, so path imports never do.
   */
  readonly packImports?: ReadonlyArray<string>;
}

export const STUDIO_APPS: ReadonlyArray<StudioApp> = [
  {
    id: "photocraft",
    name: "PhotoCraft",
    summary: "Photo editing and raster art",
    // Our build: upstream 0.24.6 plus the host bridge and page API (Truly-Free-Inc/photocraft hub-studio-bridge).
    version: "0.24.6-hub.1",
    extensions: [
      "pcraft",
      "psd",
      "psb",
      "png",
      "jpg",
      "jpeg",
      "webp",
      "gif",
      "bmp",
      "tif",
      "tiff",
      "ora",
      "pdn",
    ],
    importExtensions: [],
  },
  {
    id: "vectorcraft",
    name: "VectorCraft",
    summary: "Vector illustration",
    version: "0.27.0-hub.1",
    extensions: ["vectorcraft", "svg", "ai", "eps", "dxf", "emf", "wmf"],
    importExtensions: [],
  },
  {
    id: "figcraft",
    name: "FigCraft",
    summary: "Interface design and prototyping",
    // The company fork, which signs in to our FigCraft server.
    version: "0.18.1-tf.1",
    extensions: ["figcraft", "fig"],
    importExtensions: [],
    urlFlags: ["control"],
  },
  {
    id: "filmcraft",
    name: "FilmCraft",
    summary: "Video editing",
    version: "0.21.1-hub.1",
    extensions: ["fcproj", "mp4", "mov", "webm", "mkv"],
    // Its host `open` imports any file but a project like a dropped one. This is FilmCraft's own
    // import list (STILL, AUDIO and VIDEO_EXTENSIONS in its crates/media).
    importExtensions: [
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "tif",
      "tiff",
      "bmp",
      "tga",
      "dpx",
      "exr",
      "hdr",
      "dng",
      "psd",
      "wav",
      "wave",
      "bwf",
      "aif",
      "aiff",
      "mp3",
      "mp2",
      "m4a",
      "aac",
      "flac",
      "ogg",
      "opus",
      "mp4",
      "m4v",
      "mov",
      "mkv",
      "webm",
      "avi",
      "mxf",
      "mts",
      "m2ts",
      "m2t",
      "ts",
      "mpg",
      "mpeg",
      "vob",
      "mod",
      "tod",
      "m2v",
      "m1v",
      "mpv",
      "3gp",
      "y4m",
      "apv",
    ],
  },
  {
    id: "soundcraft",
    name: "SoundCraft",
    summary: "Audio recording and mixing",
    // Our build: upstream 0.21.0 plus the host bridge (Truly-Free-Inc/soundcraft hub-studio-bridge).
    version: "0.21.0-hub.13",
    extensions: ["scraft", "scraftz", "wav", "mp3", "flac", "ogg", "aif", "aiff", "mid", "midi"],
    // Audio and MIDI become a new track and clip, as one undo step; only .scraft replaces the session.
    importExtensions: ["wav", "aif", "aiff", "mp3", "flac", "ogg", "mid", "midi"],
    // SoundFonts (`soundfont.load`) and SFZ zips (`sfz.load`). A build without them fails the
    // import (an unknown type goes to its audio importer) and keeps the session.
    packImports: [".sf2", ".sfz.zip"],
  },
  {
    id: "pdfcraft",
    name: "PdfCraft",
    summary: "PDF reading, comments and forms",
    // Our build: upstream 0.23.2 plus the host bridge and engine.* over its automation tools
    // (Truly-Free-Inc/pdfcraft hub-studio-bridge).
    version: "0.23.2-hub.3",
    extensions: ["pdf"],
    // Its host `open` puts every PDF in a tab of its own; none adds to the open document.
    importExtensions: [],
    // `control` turns on its page API.
    urlFlags: ["control"],
  },
];

export const studioApp = (id: StudioAppId): StudioApp =>
  STUDIO_APPS.find((app) => app.id === id) ?? STUDIO_APPS[0]!;

export const isStudioAppId = (value: unknown): value is StudioAppId =>
  typeof value === "string" && (STUDIO_APP_IDS as ReadonlyArray<string>).includes(value);

function studioPathExtension(path: string): string | null {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? null : name.slice(dot + 1).toLowerCase();
}

/** The app that opens a workspace file, by extension; `null` when no Studio app takes it. */
export function studioAppForPath(path: string): StudioApp | null {
  const extension = studioPathExtension(path);
  if (extension === null) return null;
  return STUDIO_APPS.find((app) => app.extensions.includes(extension)) ?? null;
}

/** Whether `app` adds the file at `path` to its open document rather than replacing it. */
export const studioAppImports = (app: StudioApp, path: string): boolean => {
  const extension = studioPathExtension(path);
  return extension !== null && app.importExtensions.includes(extension);
};

/** Whether `app` adds the instrument pack asset `name` to its open document. */
export const studioAppImportsPack = (app: StudioApp, name: string): boolean => {
  const lower = name.toLowerCase();
  return (app.packImports ?? []).some((ending) => lower.endsWith(ending));
};

/** Every Craft app is dual-licensed by its authors, storytold. */
export const STUDIO_APPS_LICENCE = "Apache-2.0 OR MIT";
export const studioAppSourceUrl = (app: StudioApp) => `https://github.com/storytold/${app.id}`;

/**
 * Only the company FigCraft build takes a sign-in; its releases are tagged like `0.18.1-tf.1`.
 * Upstream builds are third-party code and never get a company token.
 */
export const studioAppSignsIn = (app: StudioApp): boolean =>
  app.id === "figcraft" && app.version.includes("-tf.");

/**
 * An agent may open only a file inside the workspace: no absolute, home or drive path and no
 * `..` segment, since the file is read through an asset that also accepts absolute paths.
 */
export function isStudioWorkspaceRelativePath(path: string): boolean {
  if (path === "" || /^[/\\~]/.test(path) || /^[A-Za-z]:/.test(path)) return false;
  return !path.split(/[/\\]/).includes("..");
}

export const studioBundleAssetName = (app: StudioApp) => `${app.id}-web-${app.version}.zip`;

/** Where the server serves an installed build; the version keeps cached assets honest. */
export const studioAppBasePath = (app: StudioApp) => `/api/studio/apps/${app.id}/${app.version}/`;

export const StudioInstallAppInput = Schema.Struct({ appId: StudioAppId });
export type StudioInstallAppInput = typeof StudioInstallAppInput.Type;

export const StudioInstallAppResult = Schema.Struct({
  /** Page URL path of the installed build, relative to the environment's HTTP origin. */
  basePath: Schema.String,
});
export type StudioInstallAppResult = typeof StudioInstallAppResult.Type;

const PackSegment = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/));
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const StudioPackFormat = Schema.Literals(["sf2", "sfz"]);
export type StudioPackFormat = typeof StudioPackFormat.Type;

/**
 * One instrument pack in the hub-studio packs catalog. `id`, `version`, `tag` and `asset` become
 * paths and URLs, so they are single safe segments. An SF2's licence files are release assets of
 * their own, with a sha; an SFZ zip carries its licence files inside, named by string.
 */
export const StudioPackEntry = Schema.Struct({
  id: PackSegment,
  name: Schema.String,
  version: PackSegment,
  format: StudioPackFormat,
  kind: Schema.String,
  sizeBytes: Schema.Number.check(Schema.isGreaterThan(0)),
  sha256: Sha256Hex,
  tag: PackSegment,
  asset: PackSegment,
  licence: Schema.String,
  licenceUrl: Schema.String,
  attribution: Schema.String,
  sourceUrl: Schema.String,
  sfzPaths: Schema.optional(Schema.Array(Schema.String)),
  licenceFiles: Schema.Array(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        asset: PackSegment,
        sizeBytes: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
        sha256: Sha256Hex,
      }),
    ]),
  ),
});
export type StudioPackEntry = typeof StudioPackEntry.Type;

/** Where the server serves an installed pack; the version keeps cached files honest. */
export const studioPackBasePath = (pack: Pick<StudioPackEntry, "id" | "version">) =>
  `/api/studio/packs/${pack.id}/${pack.version}/`;

/** An installed pack's credit, read from what is on disk. */
export const StudioPackCredit = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  licence: Schema.String,
  licenceUrl: Schema.String,
  attribution: Schema.String,
  sourceUrl: Schema.String,
});
export type StudioPackCredit = typeof StudioPackCredit.Type;

export const StudioPackCreditsInput = Schema.Struct({});
export type StudioPackCreditsInput = typeof StudioPackCreditsInput.Type;

export const StudioPackCreditsResult = Schema.Struct({ packs: Schema.Array(StudioPackCredit) });
export type StudioPackCreditsResult = typeof StudioPackCreditsResult.Type;

export const StudioCreateSaveUrlInput = Schema.Struct({
  /** A workspace root the server knows; the save is refused anywhere else. */
  cwd: Schema.String,
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  /**
   * Never replace a file: write under the first free name ("film (2).mp4"). The save then answers
   * 200 with a StudioSaveWritten body naming the file it wrote.
   */
  keepExisting: Schema.optional(Schema.Boolean),
});
export type StudioCreateSaveUrlInput = typeof StudioCreateSaveUrlInput.Type;

export const StudioCreateSaveUrlResult = Schema.Struct({
  /** POST the file's bytes here, relative to the environment's HTTP origin. */
  relativeUrl: Schema.String,
  expiresAt: Schema.Number,
});
export type StudioCreateSaveUrlResult = typeof StudioCreateSaveUrlResult.Type;

/** What a save issued with `keepExisting` wrote: the workspace-relative path it took. */
export const StudioSaveWritten = Schema.Struct({ relativePath: Schema.String });
export type StudioSaveWritten = typeof StudioSaveWritten.Type;

export class StudioError extends Schema.TaggedError<StudioError>()("StudioError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Agent control runs in a client: the server's Studio broker sends a request to a connected Hub
 * window (web or desktop), which answers through the app's relay. Every main window with Studio on
 * connects as a host, so an agent can ask one to open a tab for its thread.
 */
export const StudioAutomationOperation = Schema.Literals(["status", "open", "request"]);
export type StudioAutomationOperation = typeof StudioAutomationOperation.Type;

export const StudioAutomationRequest = Schema.Struct({
  requestId: Schema.String,
  operation: StudioAutomationOperation,
  /** The calling agent's thread: the request reaches only Studio tabs it owns or that are shared with it. */
  threadId: Schema.NullOr(Schema.String),
  /** `open`: the app to show. */
  appId: Schema.optional(StudioAppId),
  /** `open`: a workspace file, relative to the thread's workspace root, to open in the app. */
  path: Schema.optional(Schema.String),
  /**
   * `open`: add `path` to the document already open in the caller's tab of `appId`, through the
   * app's host `open`, instead of replacing it. The app must list the file's extension as importable.
   */
  import: Schema.optional(Schema.Boolean),
  /**
   * `open` with `import`, in place of `path`: a chat attachment the server found in the calling
   * thread's messages. The window reads it through an attachment asset URL; `name` decides the type.
   */
  attachment: Schema.optional(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /**
   * `open` with `import`, in place of `path`: an instrument pack the server installed. The window
   * fetches `path` from the environment's HTTP origin; `name` is the asset's name.
   */
  pack: Schema.optional(
    Schema.Struct({ id: Schema.String, name: Schema.String, path: Schema.String }),
  ),
  /** `request`: a control method of the open app's page API, such as `engine.execute`. */
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  /**
   * `request`: a workspace-relative path to write the file the command returns (`dataBase64`, or
   * text `data`) to, after the user confirms. The host then answers with a StudioSaveToReply.
   */
  saveTo: Schema.optional(Schema.String),
  /**
   * `open` with `import`: the agent's key for this import. The window adds the file once per key
   * and thread, and answers a retry, even one sent while the first still runs, with the first's result.
   */
  importKey: Schema.optional(Schema.String),
  /** `request`: refuse unless the caller's tab the window picks shows this app. */
  expectAppId: Schema.optional(StudioAppId),
  timeoutMs: Schema.Number,
});
export type StudioAutomationRequest = typeof StudioAutomationRequest.Type;

/** What became of a `saveTo` write; `bytes` is the file's size. */
export const StudioSaveToOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("saved"), path: Schema.String, bytes: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("declined"), path: Schema.String }),
  /** The command's result held no file to write. */
  Schema.Struct({ status: Schema.Literal("no-data") }),
  Schema.Struct({ status: Schema.Literal("failed"), path: Schema.String, reason: Schema.String }),
]);
export type StudioSaveToOutcome = typeof StudioSaveToOutcome.Type;

/** A `request` with `saveTo`: the method's result, file data replaced by a marker, and the write. */
export const StudioSaveToReply = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  saveTo: StudioSaveToOutcome,
});
export type StudioSaveToReply = typeof StudioSaveToReply.Type;

/** One Studio tab a window holds, and the threads whose agents may drive it. */
export const StudioTabStatus = Schema.Struct({
  tabId: Schema.String,
  /** The thread that created the tab. */
  ownerThreadId: Schema.String,
  /** Other threads the tab is shared with: their agents drive the same running app. */
  sharedWith: Schema.Array(Schema.String),
  appId: Schema.NullOr(StudioAppId),
  /** Workspace-relative path of the open document, if it came from the workspace. */
  documentPath: Schema.NullOr(Schema.String),
  dirty: Schema.Boolean,
  /** The open app took the host bridge (`<app>:ready`): it can open and save workspace files. */
  files: Schema.Boolean,
  /** The open app has its page API (`window.<app>`): agents can run commands in it. */
  api: Schema.Boolean,
});
export type StudioTabStatus = typeof StudioTabStatus.Type;

/** What one host holds; reported on every change so the broker can route without asking. */
export const StudioHostStatus = Schema.Struct({
  /** The host's window has focus. */
  focused: Schema.Boolean,
  /** Every Studio tab running in the window, whether or not it is on screen. */
  tabs: Schema.Array(StudioTabStatus),
  /** A dedicated Studio window: it holds at most its own tab and never adds one. */
  window: Schema.optional(Schema.Boolean),
});
export type StudioHostStatus = typeof StudioHostStatus.Type;

/** Whether `threadId`'s agents may drive `tab`: it owns the tab, or the tab is shared with it. */
export const studioTabReachableFrom = (tab: StudioTabStatus, threadId: string): boolean =>
  tab.ownerThreadId === threadId || tab.sharedWith.includes(threadId);

export const StudioAutomationConnectInput = Schema.Struct({ clientId: Schema.String });
export type StudioAutomationConnectInput = typeof StudioAutomationConnectInput.Type;

export const StudioAutomationStreamEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("connected"), connectionId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("request"),
    connectionId: Schema.String,
    request: StudioAutomationRequest,
  }),
]);
export type StudioAutomationStreamEvent = typeof StudioAutomationStreamEvent.Type;

export const StudioAutomationReportInput = Schema.Struct({
  clientId: Schema.String,
  connectionId: Schema.String,
  status: StudioHostStatus,
});
export type StudioAutomationReportInput = typeof StudioAutomationReportInput.Type;

export const StudioAutomationRespondInput = Schema.Struct({
  clientId: Schema.String,
  connectionId: Schema.String,
  requestId: Schema.String,
  ok: Schema.Boolean,
  /** `status`: a StudioHostStatus of the caller's tabs. `open`: the opened tab's StudioTabStatus. `request`: the method's result. */
  result: Schema.optional(Schema.Unknown),
  /** A sentence for the agent when `ok` is false. */
  error: Schema.optional(Schema.String),
});
export type StudioAutomationRespondInput = typeof StudioAutomationRespondInput.Type;

export const StudioFigcraftSessionInput = Schema.Struct({});
export type StudioFigcraftSessionInput = typeof StudioFigcraftSessionInput.Type;

/**
 * FigCraft's sign-in to the company FigCraft server, minted by TruSphere for the person this
 * server is bound to. `ready` carries a bearer token for `server`; ask again before `expiresIn`
 * (seconds from now) runs out, as there is no refresh token.
 */
export const StudioFigcraftSessionReady = Schema.Struct({
  status: Schema.Literal("ready"),
  /** The FigCraft server's websocket URL, such as `wss://figcraft.trulyfreehome.com/`. */
  server: Schema.String,
  token: Schema.String,
  expiresIn: Schema.Number,
});
/** TruSphere has FigCraft turned off. */
export const StudioFigcraftSessionDisabled = Schema.Struct({ status: Schema.Literal("disabled") });
/** The Hub isn't connected to TruSphere; `message` says how to connect it. */
export const StudioFigcraftSessionUnbound = Schema.Struct({
  status: Schema.Literal("unbound"),
  message: Schema.String,
});
export const StudioFigcraftSessionResult = Schema.Union([
  StudioFigcraftSessionReady,
  StudioFigcraftSessionDisabled,
  StudioFigcraftSessionUnbound,
]);
export type StudioFigcraftSessionResult = typeof StudioFigcraftSessionResult.Type;
