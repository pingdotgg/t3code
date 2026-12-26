import * as Mount from "effect/ui/Mount";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthResponse } from "@t3tools/contracts/providerSetup";
import { TERMINAL_PALETTES } from "@t3tools/shared/terminalOutput";
import type { GhosttyColor, GhosttyTheme } from "@t3tools/terminal-ghostty/core";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { makeTerminalHost } from "../terminal/terminalHost.ts";

// apps/web's ProviderAuthTerminal: the provider's sign-in CLI in a real Ghostty terminal.

/** Keystrokes go to the server in pieces no larger than this, as apps/web sends them. */
const CHUNK = 4_096;

const parseColor = (value: string, fallback: GhosttyColor): GhosttyColor => {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
  return alpha === 0 ? fallback : { r: r ?? fallback.r, g: g ?? fallback.g, b: b ?? fallback.b };
};

const themeFor = (node: HTMLElement): GhosttyTheme => {
  const dark = document.documentElement.classList.contains("dark");
  const styles = getComputedStyle(node);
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
    palette: TERMINAL_PALETTES[dark ? "dark" : "light"].map((color) =>
      parseColor(color, { r: 0, g: 0, b: 0 }),
    ),
    selectionBackground: dark ? "rgba(180, 203, 255, 0.25)" : "rgba(37, 63, 99, 0.2)",
  };
};

const URL_LINK = /^https?:\/\//iu;

/**
 * Hosts the sign-in terminal on the element. Output arrives through the args, typed input goes
 * straight to the flow in order, so keystrokes never pass through the settings Model. It reports
 * only a failure; key the element by flow and interaction so a new prompt starts a new surface.
 */
export const MountProviderAuthTerminal = Mount.makeStream(
  "MountProviderAuthTerminal",
  {
    args: {
      instanceId: ProviderInstanceId,
      flowId: Schema.String,
      interactionId: Schema.String,
      output: Schema.String,
      /** The server's count of output bytes so far; absent from older servers. */
      outputOffset: Schema.NullOr(Schema.Number),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const api = yield* SettingsAgentsApi.SettingsAgentsApi;
        return Stream.callback<"load" | "respond">((failures) =>
          Effect.gen(function* () {
            if (typeof window === "undefined") return;
            const { instanceId, flowId, interactionId } = initial;
            const responses =
              yield* Queue.unbounded<Extract<ProviderAuthResponse, { type: "terminal" }>>();
            const respond = (response: Extract<ProviderAuthResponse, { type: "terminal" }>) => {
              for (let at = 0; at < Math.max(1, response.data.length); at += CHUNK) {
                Queue.offerUnsafe(responses, {
                  ...response,
                  data: response.data.slice(at, at + CHUNK),
                });
              }
            };
            yield* Stream.fromQueue(responses).pipe(
              Stream.runForEach((response) =>
                api.respondProviderAuth({ instanceId, flowId, interactionId, response }),
              ),
              Effect.catch(() => Effect.sync(() => Queue.offerUnsafe(failures, "respond"))),
              Effect.forkScoped,
            );

            const { GhosttyTerminalSurface } = yield* Effect.promise(
              () => import("@t3tools/terminal-ghostty/surface"),
            );
            const surface = yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () =>
                  GhosttyTerminalSurface.create(node, {
                    host: makeTerminalHost(undefined).host,
                    theme: themeFor(node),
                    font: { size: 13 },
                    onData: (data) => respond({ type: "terminal", data }),
                    onBinary: (data) => respond({ type: "terminal", data, binary: true }),
                    onReply: (data) => respond({ type: "terminal", data }),
                    onResize: (cols, rows) =>
                      respond({ type: "terminal", data: "", size: { cols, rows } }),
                    onSelectionChange: () => {},
                    beforeKey: (event) => event.key !== "Tab",
                    onLinkActivate: (url) => {
                      if (URL_LINK.test(url)) window.open(url, "_blank", "noopener,noreferrer");
                    },
                  }),
                catch: () => "load" as const,
              }),
              (created) => Effect.sync(() => created.dispose()),
            ).pipe(Effect.tapError(() => Effect.sync(() => Queue.offerUnsafe(failures, "load"))));

            let written = 0;
            const show = (output: string, outputOffset: number | null) => {
              const offset = outputOffset ?? output.length;
              const delta = offset - written;
              if (delta > 0 && delta <= output.length) surface.write(output.slice(-delta));
              else if (delta !== 0) surface.resetAndWrite(output);
              written = offset;
            };
            show(initial.output, initial.outputOffset);
            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => show(next.output, next.outputOffset)),
            ).pipe(Effect.forkScoped);
          }).pipe(Effect.ignore),
        );
      }),
    ),
);
