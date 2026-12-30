import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import { TERMINAL_PALETTES } from "@t3tools/shared/terminalOutput";
import type { GhosttyColor, GhosttyTheme } from "@t3tools/terminal-ghostty/core";
import { isTerminalUrl } from "@t3tools/terminal-ghostty/links";
import { GhosttyTerminalSurface, type TerminalFindMatch } from "@t3tools/terminal-ghostty/surface";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { currentPlatform, terminalYieldsKey } from "../../lib/keybindings.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { makeTerminalHost } from "./terminalHost.ts";
import {
  isTerminalClearShortcut,
  isTerminalFindShortcut,
  TERMINAL_CLEAR,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
} from "./terminalKeys.ts";
import { isTerminalInterrupt, writeTerminalInput } from "./terminalInput.ts";
import { terminalPathTarget } from "./workspacePath.ts";

/** What a mounted terminal reports to its drawer; output itself never leaves the mount. */
export const GhosttyTerminalEvent = UiSchema.TaggedEnum({
  ChangedStatus: {
    status: Schema.Literals(["running", "exited", "error"]),
    exitCode: Schema.NullOr(Schema.Number),
  },
  ChangedActivity: { label: Schema.String },
  /** An existing file or folder clicked in output: its host path and line (0 for none). */
  ActivatedPath: { path: Schema.String, line: Schema.Number },
  /** A web link clicked in output, for the in-app browser (`linksInApp`, without Cmd/Ctrl). */
  ActivatedUrl: { url: Schema.String },
  FailedTerminal: { message: Schema.String },
  /** A right-click or the menu key; the drawer shows the menu and answers with `menuAction`. */
  RequestedContextMenu: {
    x: Schema.Number,
    y: Schema.Number,
    hasSelection: Schema.Boolean,
  },
  /** Add to chat: the selected output, its line numbers taken when the item was picked. */
  AddedSelectionToChat: { lineStart: Schema.Number, lineEnd: Schema.Number, text: Schema.String },
  /** The mount took `menuAction`: ran it, or dropped one an earlier surface's menu asked for. */
  HandledMenuAction: { seq: Schema.Number },
  /** apps/web's terminal find shortcut, pressed in this terminal. */
  RequestedFind: {},
  /** `findAction` ran: the match shown (-1 for none) among the matches for its query. */
  FoundMatches: { seq: Schema.Number, active: Schema.Number, total: Schema.Number },
});
export type GhosttyTerminalEvent = typeof GhosttyTerminalEvent.Type;

/** apps/web's terminal context menu actions. */
export const TerminalMenuAction = Schema.Literals([
  "add-to-chat",
  "copy",
  "paste",
  "select-all",
  "scroll-to-bottom",
]);
export type TerminalMenuAction = typeof TerminalMenuAction.Type;

/** apps/web's terminal find: a new query, a step from the shown match, or closing the bar. */
export const TerminalFindAction = UiSchema.TaggedEnum({
  Query: { query: Schema.String },
  Step: { forward: Schema.Boolean },
  Close: {},
});
export type TerminalFindAction = typeof TerminalFindAction.Type;

/** apps/web's normalizeTerminalContextText. */
const normalizeSelection = (text: string) => text.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");

const writeSystemMessage = (surface: GhosttyTerminalSurface, message: string) =>
  surface.write(`\r\n[terminal] ${message}\r\n`);

const clipboardAvailable = (method: "readText" | "writeText") =>
  typeof navigator !== "undefined" && typeof navigator.clipboard?.[method] === "function";

const parseColor = (value: string, fallback: GhosttyColor): GhosttyColor => {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
  return alpha === 0 ? fallback : { r: r ?? fallback.r, g: g ?? fallback.g, b: b ?? fallback.b };
};

/** The terminal theme from the pane's own colours, so it follows the app palette. */
function themeFor(node: HTMLElement, scheme: "dark" | "light"): GhosttyTheme {
  const styles = getComputedStyle(node);
  const dark = scheme === "dark";
  return {
    background: parseColor(
      styles.backgroundColor,
      dark ? { r: 14, g: 18, b: 24 } : { r: 255, g: 255, b: 255 },
    ),
    foreground: parseColor(
      styles.color,
      dark ? { r: 237, g: 241, b: 247 } : { r: 28, g: 33, b: 41 },
    ),
    cursor: dark ? { r: 180, g: 203, b: 255 } : { r: 38, g: 56, b: 78 },
    palette: TERMINAL_PALETTES[scheme].map((color) => parseColor(color, { r: 0, g: 0, b: 0 })),
    selectionBackground: dark ? "rgba(180, 203, 255, 0.25)" : "rgba(37, 63, 99, 0.2)",
  };
}

/** Whether a link's target exists, settled by a stat the mount's fiber makes. */
interface PathCheck {
  readonly path: string;
  readonly settle: (exists: boolean) => void;
}

/**
 * Hosts apps/web's Ghostty surface on the element. The mount attaches to the PTY itself and
 * feeds output straight to the canvas, so output never passes through the component's Model;
 * typed input, replies and resizes go back to the PTY in order. The drawer restarts a stopped
 * shell by keying the element anew.
 */
export const MountGhosttyTerminal = Mount.makeStream(
  "MountGhosttyTerminal",
  {
    args: {
      threadId: ThreadId,
      terminalId: Schema.String,
      cwd: Schema.String,
      theme: Schema.Literals(["dark", "light"]),
      locale: Schema.String,
      fontFamily: Schema.String,
      fontSize: Schema.Number,
      /** Hidden with its drawer: the surface stops drawing but keeps its session. */
      visible: Schema.Boolean,
      /** Without terminal-operate permission the terminal shows output but takes no input. */
      readOnly: Schema.Boolean,
      /** Whether paths in output may become links, which needs a stat on the host. */
      canOpenPaths: Schema.Boolean,
      /** The host's home folder, which `~/` paths in output name. */
      homeDirectory: Schema.optional(Schema.String),
      /** Web links open in the in-app browser; otherwise, or with Cmd/Ctrl, in the system's. */
      linksInApp: Schema.Boolean,
      /** A picked menu item the mount has not reported handled; it runs once per `seq`. */
      menuAction: Schema.NullOr(Schema.Struct({ action: TerminalMenuAction, seq: Schema.Number })),
      /** A find action the mount has not reported; it runs once per `seq`. */
      findAction: Schema.NullOr(Schema.Struct({ action: TerminalFindAction, seq: Schema.Number })),
      /** The app's keymap and its `when` context here, for the keys the terminal hands back. */
      keybindings: ResolvedKeybindingsConfig,
      shortcutContext: Schema.Record(Schema.String, Schema.UndefinedOr(Schema.Boolean)),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const files = yield* FilesApi.FilesApi;
        const rpc = yield* T3Rpc.T3Rpc;
        return Stream.callback<GhosttyTerminalEvent>((events) =>
          Effect.gen(function* () {
            if (typeof window === "undefined") return;
            const terminalHost = makeTerminalHost(initial.locale);
            const { threadId, terminalId, cwd } = initial;
            const input = yield* Queue.unbounded<{
              readonly data: string;
              readonly generation: number;
            }>();
            const interrupts = yield* Queue.unbounded<string>();
            // apps/web's terminalInputWriter: Ctrl+C or Ctrl+D skips the queue and cancels the
            // input still queued or sending before it, such as the rest of a long paste.
            let interruptCount = 0;
            const resizes = yield* Queue.sliding<{ readonly cols: number; readonly rows: number }>(
              1,
            );
            const pathChecks = yield* Queue.unbounded<PathCheck>();
            let readOnly = initial.readOnly;
            let canOpenPaths = initial.canOpenPaths;
            let homeDirectory = initial.homeDirectory;
            let linksInApp = initial.linksInApp;
            let shortcuts = { keybindings: initial.keybindings, context: initial.shortcutContext };
            const yieldsToApp = (event: KeyboardEvent) =>
              terminalYieldsKey(
                {
                  key: event.key,
                  code: event.code,
                  meta: event.metaKey,
                  ctrl: event.ctrlKey,
                  shift: event.shiftKey,
                  alt: event.altKey,
                },
                shortcuts,
              );
            // What earlier stats found, so a link hovered once activates without asking again.
            const knownPaths = new Map<string, boolean>();
            // The hovered candidate's readings, longest first.
            let hoveredLink: ReadonlyArray<string> = [];
            // apps/web handles a session's end once: the surface says why, the drawer closes it.
            let ended = false;
            const report = (event: GhosttyTerminalEvent) => Queue.offerUnsafe(events, event);
            // A session that failed to start has no PTY, so keystrokes into it fail with a
            // lookup error that would hide why it failed (a missing folder, say).
            let attachFailed = false;
            // Listeners start before the surface finishes loading; the menu waits for it.
            let ready: GhosttyTerminalSurface | null = null;
            // The selection when the menu opened, which Copy copies even if output moved it.
            let menuSelection: string | null = null;
            // Each menu supersedes the last one's pending actions; an action already given
            // when the terminal mounts belongs to an earlier surface.
            let menuGeneration = 0;
            let appliedSeq = initial.menuAction?.seq ?? 0;
            let appliedFindSeq = initial.findAction?.seq ?? 0;
            let findQuery = "";
            let findMatches: ReadonlyArray<TerminalFindMatch> = [];
            let findActive = -1;

            const write = (data: string, cancelled?: () => boolean) =>
              writeTerminalInput(
                data,
                (chunk, framing) =>
                  files.terminalWrite({ threadId, terminalId, data: chunk, framing }),
                cancelled,
              ).pipe(
                Effect.catch((error) =>
                  Effect.sync(
                    () =>
                      attachFailed ||
                      report(
                        GhosttyTerminalEvent.FailedTerminal({
                          message: FilesApi.filesErrorText(error),
                        }),
                      ),
                  ),
                ),
              );
            // Keystrokes, pastes and terminal replies reach the PTY in the order they were made;
            // input longer than one write goes in pieces that later input waits behind.
            yield* Stream.fromQueue(input).pipe(
              Stream.runForEach(({ data, generation }) =>
                write(data, () => generation !== interruptCount),
              ),
              Effect.forkScoped,
            );
            yield* Stream.fromQueue(interrupts).pipe(
              Stream.runForEach((data) => write(data)),
              Effect.forkScoped,
            );
            const send = (data: string) => {
              if (isTerminalInterrupt(data)) {
                interruptCount += 1;
                Queue.offerUnsafe(interrupts, data);
              } else {
                Queue.offerUnsafe(input, { data, generation: interruptCount });
              }
            };
            yield* Stream.fromQueue(pathChecks).pipe(
              Stream.runForEach(({ path, settle }) =>
                rpc.client.pipe(
                  Effect.flatMap((client) =>
                    client[WS_METHODS.filesystemGetMetadata]({ paths: [path] }),
                  ),
                  Effect.map(({ entries }) => {
                    const kind = entries[0]?.kind;
                    return kind === "file" || kind === "directory";
                  }),
                  Effect.orElseSucceed(() => false),
                  Effect.map((exists) => {
                    knownPaths.set(path, exists);
                    settle(exists);
                  }),
                ),
              ),
              Effect.forkScoped,
            );
            const pathExists = (text: string): Promise<boolean> => {
              const target = canOpenPaths ? terminalPathTarget(text, cwd, homeDirectory) : null;
              if (target === null) return Promise.resolve(false);
              const known = knownPaths.get(target.path);
              if (known !== undefined) return Promise.resolve(known);
              return new Promise((settle) =>
                Queue.offerUnsafe(pathChecks, { path: target.path, settle }),
              );
            };
            const sendKeys = (event: KeyboardEvent, data: string) => {
              event.preventDefault();
              event.stopPropagation();
              if (!readOnly) send(data);
              return false;
            };
            yield* Stream.fromQueue(resizes).pipe(
              Stream.runForEach(({ cols, rows }) =>
                files.terminalResize({ threadId, terminalId, cols, rows }).pipe(Effect.ignore),
              ),
              Effect.forkScoped,
            );

            const surface = yield* Effect.acquireRelease(
              Effect.promise(() =>
                GhosttyTerminalSurface.create(node, {
                  host: terminalHost.host,
                  theme: themeFor(node, initial.theme),
                  font: { family: initial.fontFamily, size: initial.fontSize },
                  visible: initial.visible,
                  onData: (data) => {
                    if (!readOnly) send(data);
                  },
                  onBinary: (data) => {
                    if (!readOnly) send(data);
                  },
                  onReply: send,
                  onResize: (cols, rows) => Queue.offerUnsafe(resizes, { cols, rows }),
                  onSelectionChange: () => {},
                  onContextMenu: (event) => {
                    // Prevent before anything else; Electron's text menu offers a disabled Paste over the canvas.
                    event.preventDefault();
                    if (ready === null) return;
                    const text = ready.hasSelection() ? ready.getSelection() : "";
                    menuSelection = normalizeSelection(text).length > 0 ? text : null;
                    menuGeneration += 1;
                    report(
                      GhosttyTerminalEvent.RequestedContextMenu({
                        x: event.clientX,
                        y: event.clientY,
                        hasSelection: menuSelection !== null,
                      }),
                    );
                  },
                  beforeKey: (event) => {
                    // A key the app took in the capture phase (F6, Back) isn't the shell's too.
                    if (event.defaultPrevented) return false;
                    const platform = currentPlatform();
                    if (isTerminalFindShortcut(event, platform)) {
                      event.preventDefault();
                      event.stopPropagation();
                      report(GhosttyTerminalEvent.RequestedFind());
                      return false;
                    }
                    // apps/web: a key bound to a command the app runs with focus here, such as
                    // one declared `when: terminalFocus`, bubbles to it instead of the shell.
                    if (yieldsToApp(event)) return false;
                    // Full-screen apps such as vim read their own modified arrows.
                    const navigation =
                      ready === null || ready.isAlternateScreen()
                        ? null
                        : terminalNavigationShortcutData(event, platform);
                    if (navigation !== null) return sendKeys(event, navigation);
                    const deletion = terminalDeleteShortcutData(event, platform);
                    if (deletion !== null) return sendKeys(event, deletion);
                    if (isTerminalClearShortcut(event, platform)) {
                      return sendKeys(event, TERMINAL_CLEAR);
                    }
                    return true;
                  },
                  // A path is a link only once the host says it exists, as apps/web.
                  canActivateLink: (text) => {
                    if (isTerminalUrl(text)) return true;
                    const known = (reading: string) => {
                      const target = canOpenPaths
                        ? terminalPathTarget(reading, cwd, homeDirectory)
                        : null;
                      return target === null ? false : knownPaths.get(target.path);
                    };
                    // A shorter reading stands in only once every longer one is known to be no file.
                    const index = hoveredLink.indexOf(text);
                    return (
                      known(text) === true &&
                      hoveredLink.slice(0, Math.max(0, index)).every((r) => known(r) === false)
                    );
                  },
                  validateLink: (text) =>
                    isTerminalUrl(text) ? Promise.resolve(true) : pathExists(text),
                  onLinkHover: (text, ...fallbacks) => {
                    hoveredLink = text !== null && !isTerminalUrl(text) ? [text, ...fallbacks] : [];
                    for (const reading of hoveredLink) void pathExists(reading);
                  },
                  onLinkActivate: (text, event) => {
                    if (isTerminalUrl(text)) {
                      if (linksInApp && !event.metaKey && !event.ctrlKey) {
                        report(GhosttyTerminalEvent.ActivatedUrl({ url: text }));
                        return;
                      }
                      // Opened in the click itself: a popup after an awaited request is blocked.
                      window.open(text, "_blank", "noopener,noreferrer");
                      return;
                    }
                    const target = canOpenPaths
                      ? terminalPathTarget(text, cwd, homeDirectory)
                      : null;
                    if (target !== null) report(GhosttyTerminalEvent.ActivatedPath(target));
                  },
                }),
              ),
              (created) => Effect.sync(() => created.dispose()),
            );

            const end = (exitCode: number | null, closed: boolean) => {
              if (ended) return;
              ended = true;
              const m = messagesFor(terminalHost.locale());
              writeSystemMessage(
                surface,
                closed ? m(msg("Terminal closed")) : m(msg("Process exited")),
              );
              report(GhosttyTerminalEvent.ChangedStatus({ status: "exited", exitCode }));
            };

            const attach = Effect.suspend(() => {
              attachFailed = false;
              return files
                .terminalAttach({
                  threadId,
                  terminalId,
                  cwd,
                  cols: surface.cols,
                  rows: surface.rows,
                })
                .pipe(
                  Stream.runForEach((event) =>
                    Effect.sync(() =>
                      FilesApi.TerminalStreamEvent.match(event, {
                        Reset: ({ history, running }) => {
                          surface.resetAndWrite(history);
                          // The attach restarts a stopped shell, so a stopped snapshot is
                          // followed by a restart rather than meaning the session ended.
                          if (!running) return;
                          ended = false;
                          report(
                            GhosttyTerminalEvent.ChangedStatus({
                              status: "running",
                              exitCode: null,
                            }),
                          );
                        },
                        Output: ({ data }) => surface.write(data),
                        Exited: ({ exitCode }) => end(exitCode, false),
                        Closed: () => end(null, true),
                        Failed: ({ message }) => {
                          attachFailed = true;
                          surface.write(`\r\n[terminal] ${message}\r\n`);
                          report(
                            GhosttyTerminalEvent.ChangedStatus({ status: "error", exitCode: null }),
                          );
                        },
                        Cleared: () => surface.resetAndWrite(""),
                        Activity: ({ label, running }) =>
                          report(
                            GhosttyTerminalEvent.ChangedActivity({ label: running ? label : "" }),
                          ),
                      }),
                    ),
                  ),
                  Effect.catch((error) =>
                    Effect.sync(() => {
                      attachFailed = true;
                      const message = FilesApi.filesErrorText(error);
                      // apps/web writes why the session could not start into the terminal.
                      surface.write(`\r\n[terminal] ${message}\r\n`);
                      report(GhosttyTerminalEvent.FailedTerminal({ message }));
                      report(
                        GhosttyTerminalEvent.ChangedStatus({ status: "error", exitCode: null }),
                      );
                    }),
                  ),
                );
            });

            ready = surface;
            surface.input.readOnly = readOnly;

            const runMenuAction = (action: TerminalMenuAction, generation: number) => {
              const current = () => generation === menuGeneration;
              const focus = () => {
                if (current()) surface.focus();
              };
              switch (action) {
                case "add-to-chat":
                  return Effect.sync(() => {
                    // Output keeps moving the selected rows while a menu is open, so take the
                    // line numbers now, and only if the same text is still selected.
                    const text = surface.hasSelection() ? surface.getSelection() : "";
                    const position = surface.getSelectionPosition();
                    const normalized = normalizeSelection(text);
                    if (
                      menuSelection === null ||
                      text !== menuSelection ||
                      position === null ||
                      normalized.length === 0
                    ) {
                      return;
                    }
                    const lineStart = position.start.y + 1;
                    report(
                      GhosttyTerminalEvent.AddedSelectionToChat({
                        lineStart,
                        lineEnd: Math.max(lineStart, position.end.y + 1),
                        text: normalized,
                      }),
                    );
                    surface.clearSelection();
                    focus();
                  });
                case "copy": {
                  const text = menuSelection;
                  if (text === null) return Effect.void;
                  if (!clipboardAvailable("writeText")) {
                    writeSystemMessage(
                      surface,
                      messagesFor(terminalHost.locale())(
                        msg("Clipboard API is unavailable while copying terminal selection."),
                      ),
                    );
                    return Effect.sync(focus);
                  }
                  return Effect.promise(() =>
                    navigator.clipboard.writeText(text).then(
                      () => true,
                      () => false,
                    ),
                  ).pipe(
                    Effect.map((copied) => {
                      if (!copied && current()) {
                        writeSystemMessage(
                          surface,
                          messagesFor(terminalHost.locale())(
                            msg("Failed to copy terminal selection to the clipboard."),
                          ),
                        );
                      }
                      focus();
                    }),
                  );
                }
                case "paste": {
                  if (!clipboardAvailable("readText")) {
                    writeSystemMessage(
                      surface,
                      messagesFor(terminalHost.locale())(
                        msg("Clipboard API is unavailable while reading terminal input."),
                      ),
                    );
                    return Effect.void;
                  }
                  // The surface owns the read, so a paste shortcut supersedes this one.
                  return Effect.promise(() =>
                    surface
                      .pasteFromClipboard(() => navigator.clipboard.readText(), current)
                      .then(
                        () => true,
                        () => false,
                      ),
                  ).pipe(
                    Effect.map((pasted) => {
                      if (pasted) return focus();
                      if (!current()) return;
                      writeSystemMessage(
                        surface,
                        messagesFor(terminalHost.locale())(
                          msg("Failed to read terminal input from the clipboard."),
                        ),
                      );
                    }),
                  );
                }
                case "select-all":
                  return Effect.sync(() => {
                    surface.selectAll();
                    focus();
                  });
                case "scroll-to-bottom":
                  return Effect.sync(() => {
                    surface.scrollToBottom();
                    focus();
                  });
              }
            };

            const runFindAction = (action: TerminalFindAction) => {
              switch (action._tag) {
                case "Query": {
                  const matches = surface.findMatches(action.query);
                  // The newest match first, nearest the prompt.
                  const active = matches.length - 1;
                  const match = matches[active];
                  if (match !== undefined) surface.revealMatch(match, action.query);
                  else if (findActive >= 0) surface.clearSelection();
                  findQuery = action.query;
                  findMatches = matches;
                  findActive = active;
                  return;
                }
                case "Step": {
                  if (findQuery.length === 0) return;
                  // Output since the last step can add or move matches, so search again from the current one.
                  const current = findMatches[findActive];
                  const matches = surface.findMatches(findQuery);
                  // The surface hands back the same hits while its scrollback is unchanged.
                  const at =
                    matches === findMatches
                      ? findActive
                      : current === undefined
                        ? -1
                        : matches.findIndex(
                            (match) =>
                              match.row > current.row ||
                              (match.row === current.row && match.index >= current.index),
                          );
                  const after = at === -1 ? matches.length : at;
                  const found = matches[at];
                  const exact =
                    found !== undefined &&
                    current !== undefined &&
                    found.row === current.row &&
                    found.index === current.index;
                  const next = action.forward ? (exact ? after + 1 : after) : after - 1;
                  const active =
                    matches.length === 0 ? -1 : (next + matches.length) % matches.length;
                  const match = matches[active];
                  if (match !== undefined) surface.revealMatch(match, findQuery);
                  findMatches = matches;
                  findActive = active;
                  return;
                }
                case "Close":
                  surface.clearFindCache();
                  // A selected match would turn the next Ctrl+C into a copy.
                  if (findActive >= 0) surface.clearSelection();
                  findQuery = "";
                  findMatches = [];
                  findActive = -1;
                  surface.focus();
                  return;
              }
            };

            let scheme = initial.theme;
            let font = `${initial.fontFamily}:${initial.fontSize}`;
            yield* Effect.forkScoped(attach);
            if (initial.menuAction !== null) {
              report(GhosttyTerminalEvent.HandledMenuAction({ seq: initial.menuAction.seq }));
            }
            // A new surface has no matches for a query an earlier one searched.
            if (initial.findAction !== null) {
              report(
                GhosttyTerminalEvent.FoundMatches({
                  seq: initial.findAction.seq,
                  active: -1,
                  total: 0,
                }),
              );
            }
            if (initial.visible) surface.focus();
            yield* Stream.runForEach(changes, (next) =>
              Effect.gen(function* () {
                terminalHost.setLocale(next.locale);
                surface.setVisible(next.visible);
                readOnly = next.readOnly;
                linksInApp = next.linksInApp;
                shortcuts = { keybindings: next.keybindings, context: next.shortcutContext };
                surface.input.readOnly = readOnly;
                homeDirectory = next.homeDirectory;
                if (next.canOpenPaths !== canOpenPaths) {
                  canOpenPaths = next.canOpenPaths;
                  knownPaths.clear();
                }
                if (next.theme !== scheme) {
                  scheme = next.theme;
                  surface.setTheme(themeFor(node, scheme));
                }
                if (`${next.fontFamily}:${next.fontSize}` !== font) {
                  font = `${next.fontFamily}:${next.fontSize}`;
                  yield* Effect.promise(() =>
                    surface.setFont({ family: next.fontFamily, size: next.fontSize }),
                  );
                }
                const menuAction = next.menuAction;
                if (menuAction !== null && menuAction.seq !== appliedSeq) {
                  appliedSeq = menuAction.seq;
                  yield* Effect.forkScoped(runMenuAction(menuAction.action, menuGeneration));
                  report(GhosttyTerminalEvent.HandledMenuAction({ seq: menuAction.seq }));
                }
                const findAction = next.findAction;
                if (findAction !== null && findAction.seq !== appliedFindSeq) {
                  appliedFindSeq = findAction.seq;
                  runFindAction(findAction.action);
                  report(
                    GhosttyTerminalEvent.FoundMatches({
                      seq: findAction.seq,
                      active: findActive,
                      total: findMatches.length,
                    }),
                  );
                }
              }),
            ).pipe(Effect.forkScoped);
          }),
        );
      }),
    ),
);
