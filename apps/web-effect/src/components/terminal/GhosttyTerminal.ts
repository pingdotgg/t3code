import { ThreadId } from "@t3tools/contracts";
import { Mount, UiSchema } from "@effect/ui";
import { TERMINAL_PALETTES } from "@t3tools/shared/terminalOutput";
import type { GhosttyColor, GhosttyTheme } from "@t3tools/terminal-ghostty/core";
import { configureGhosttyHost } from "@t3tools/terminal-ghostty/host";
import { GhosttyTerminalSurface } from "@t3tools/terminal-ghostty/surface";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import * as FilesApi from "../../services/FilesApi.ts";

// The surface's accessible names follow the newest locale any mounted terminal was given.
let labelsLocale: string | undefined;
const labelListeners = new Set<() => void>();
configureGhosttyHost({
  labels: () => {
    const m = messagesFor(labelsLocale);
    return { input: m(msg("Terminal input")), scrollback: m(msg("Terminal scrollback")) };
  },
  subscribeLabels: (listener) => {
    labelListeners.add(listener);
    return () => labelListeners.delete(listener);
  },
  // Linux can turn off middle-click PRIMARY paste; only the desktop app can read that setting.
  primaryPasteEnabled: () => desktopBridge?.getPrimaryPasteEnabled?.() !== false,
});

const applyLabelsLocale = (locale: string) => {
  if (locale === labelsLocale) return;
  labelsLocale = locale;
  for (const listener of labelListeners) listener();
};

/** What a mounted terminal reports to its drawer; output itself never leaves the mount. */
export const GhosttyTerminalEvent = UiSchema.TaggedEnum({
  ChangedStatus: {
    status: Schema.Literals(["running", "exited", "error"]),
    exitCode: Schema.NullOr(Schema.Number),
  },
  ChangedActivity: { label: Schema.String },
  ActivatedPath: { path: Schema.String, line: Schema.Number },
  FailedTerminal: { message: Schema.String },
});
export type GhosttyTerminalEvent = typeof GhosttyTerminalEvent.Type;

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

const URL_LINK = /^https?:\/\//u;

/**
 * Hosts apps/web's Ghostty surface on the element. The mount attaches to the PTY itself and
 * feeds output straight to the canvas, so output never passes through the component's Model;
 * typed input, replies and resizes go back to the PTY in order. A new `attempt` re-attaches,
 * restarting a stopped shell.
 */
export const MountGhosttyTerminal = Mount.makeStream(
  "MountGhosttyTerminal",
  {
    args: {
      threadId: ThreadId,
      terminalId: Schema.String,
      cwd: Schema.String,
      theme: Schema.Literals(["dark", "light"]),
      attempt: Schema.Number,
      locale: Schema.String,
      fontFamily: Schema.String,
      fontSize: Schema.Number,
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const files = yield* FilesApi.FilesApi;
        return Stream.callback<GhosttyTerminalEvent>((events) =>
          Effect.gen(function* () {
            if (typeof window === "undefined") return;
            applyLabelsLocale(initial.locale);
            const { threadId, terminalId, cwd } = initial;
            const input = yield* Queue.unbounded<string>();
            const resizes = yield* Queue.sliding<{ readonly cols: number; readonly rows: number }>(
              1,
            );
            const report = (event: GhosttyTerminalEvent) => Queue.offerUnsafe(events, event);
            // A session that failed to start has no PTY, so keystrokes into it fail with a
            // lookup error that would hide why it failed (a missing folder, say).
            let attachFailed = false;

            // Keystrokes, pastes and terminal replies reach the PTY in the order they were made.
            yield* Stream.fromQueue(input).pipe(
              Stream.runForEach((data) =>
                files.terminalWrite({ threadId, terminalId, data }).pipe(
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
                ),
              ),
              Effect.forkScoped,
            );
            yield* Stream.fromQueue(resizes).pipe(
              Stream.runForEach(({ cols, rows }) =>
                files.terminalResize({ threadId, terminalId, cols, rows }).pipe(Effect.ignore),
              ),
              Effect.forkScoped,
            );

            const surface = yield* Effect.acquireRelease(
              Effect.promise(() =>
                GhosttyTerminalSurface.create(node, {
                  theme: themeFor(node, initial.theme),
                  font: { family: initial.fontFamily, size: initial.fontSize },
                  onData: (data) => Queue.offerUnsafe(input, data),
                  onBinary: (data) => Queue.offerUnsafe(input, data),
                  onReply: (data) => Queue.offerUnsafe(input, data),
                  onResize: (cols, rows) => Queue.offerUnsafe(resizes, { cols, rows }),
                  onSelectionChange: () => {},
                  beforeKey: () => true,
                  onLinkActivate: (text) => {
                    if (URL_LINK.test(text)) {
                      window.open(text, "_blank", "noopener,noreferrer");
                      return;
                    }
                    const position = /^(.*?)(?::(\d+))?(?::\d+)?$/u.exec(text);
                    report(
                      GhosttyTerminalEvent.ActivatedPath({
                        path: position?.[1] ?? text,
                        line: position?.[2] ? Number(position[2]) : 0,
                      }),
                    );
                  },
                }),
              ),
              (created) => Effect.sync(() => created.dispose()),
            );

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
                          report(
                            GhosttyTerminalEvent.ChangedStatus({
                              status: running ? "running" : "exited",
                              exitCode: null,
                            }),
                          );
                        },
                        Output: ({ data }) => surface.write(data),
                        Exited: ({ exitCode }) =>
                          report(
                            GhosttyTerminalEvent.ChangedStatus({ status: "exited", exitCode }),
                          ),
                        Closed: () =>
                          report(
                            GhosttyTerminalEvent.ChangedStatus({
                              status: "exited",
                              exitCode: null,
                            }),
                          ),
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

            let attempt = initial.attempt;
            let scheme = initial.theme;
            let font = `${initial.fontFamily}:${initial.fontSize}`;
            let attached = yield* Effect.forkScoped(attach);
            surface.focus();
            yield* Stream.runForEach(changes, (next) =>
              Effect.gen(function* () {
                applyLabelsLocale(next.locale);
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
                if (next.attempt !== attempt) {
                  attempt = next.attempt;
                  yield* Fiber.interrupt(attached);
                  attached = yield* Effect.forkScoped(attach);
                }
              }),
            ).pipe(Effect.forkScoped);
          }),
        );
      }),
    ),
);
