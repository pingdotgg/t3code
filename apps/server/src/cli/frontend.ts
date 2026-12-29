import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  DesktopFrontendResponse,
  type DesktopFrontendRequest,
} from "@t3tools/contracts/desktopAppActivation";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import { expandHomePath } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";
import { requestDesktopApp } from "./desktopAppControl.ts";

// The user may be comparing a server fingerprint in the desktop app.
const RESPONSE_TIMEOUT_MS = 5 * 60_000;

const runFrontendAction = Effect.fn("cli.frontend")(function* (
  baseDir: Option.Option<string>,
  action: DesktopFrontendRequest["action"],
) {
  const response = yield* requestDesktopApp({
    command: "t3 frontend",
    baseDir,
    isResponse: Schema.is(DesktopFrontendResponse),
    responseTimeoutMs: RESPONSE_TIMEOUT_MS,
    makeRequest: ({ requestId }) => ({
      version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
      requestId,
      type: "frontend",
      action,
    }),
  });
  if (!response.ok) {
    return yield* new CliError.UserError({
      cause: response,
      // Desktop apps from before this command reject the request type.
      userMessage:
        response.code === "invalid-request"
          ? "The running desktop app does not support `t3 frontend`. Update it, then try again."
          : response.message,
    });
  }
  const saved =
    response.saved &&
    ("server" in response.saved ? response.saved.server : response.saved.directory);
  yield* Console.log(
    saved === null
      ? "T3 Code is using its bundled frontend."
      : response.active
        ? `T3 Code is using the custom frontend at ${saved}.`
        : `T3 Code is using its bundled frontend. The saved one at ${saved} is not in use.`,
  );
});

const useCommand = Command.make("use", {
  baseDir: baseDirFlag,
  source: Argument.String("source").pipe(
    Argument.withDescription(
      "URL of a T3 Code development server, or a build folder containing index.html.",
    ),
  ),
}).pipe(
  Command.withDescription(
    "Switch the running desktop app to a custom frontend and reload its window. It runs with your desktop permissions, so only use code you trust.",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const path = yield* Path.Path;
      const value = flags.source.trim();
      // An unset shell variable must not select the current directory.
      if (value === "") {
        const userMessage = "Give the URL of a development server or a build folder.";
        return yield* new CliError.UserError({ cause: userMessage, userMessage });
      }
      const source = /^https?:\/\//i.test(value)
        ? { server: value }
        : { directory: path.resolve(yield* expandHomePath(value)) };
      yield* runFrontendAction(flags.baseDir, { type: "use", source });
    }),
  ),
);

const statusCommand = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show which frontend the running desktop app uses."),
  Command.withHandler((flags) => runFrontendAction(flags.baseDir, { type: "status" })),
);

const restoreCommand = Command.make("restore", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Switch the running desktop app back to its bundled frontend."),
  Command.withHandler((flags) => runFrontendAction(flags.baseDir, { type: "restore" })),
);

export const frontendCommand = Command.make("frontend").pipe(
  Command.withDescription("Switch the running desktop app to a custom frontend, or back."),
  Command.withSubcommands([useCommand, statusCommand, restoreCommand]),
);
