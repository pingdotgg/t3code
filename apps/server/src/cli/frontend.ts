import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import { expandHomePath } from "../os-jank.ts";
import { requestDesktopApp } from "./app.ts";
import { baseDirFlag } from "./config.ts";

const requestFrontend = Effect.fn("cli.frontend")(function* (
  baseDir: Option.Option<string>,
  payload: { readonly source?: string | null },
) {
  const response = yield* requestDesktopApp(baseDir, { type: "frontend", ...payload });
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
  if ("message" in response) yield* Console.log(response.message);
});

const useCommand = Command.make("use", {
  baseDir: baseDirFlag,
  source: Argument.String("source").pipe(
    Argument.withSchema(TrimmedNonEmptyString),
    Argument.withDescription("Local T3 Code development server URL, or a build folder."),
  ),
}).pipe(
  Command.withDescription(
    "Switch the running desktop app to a custom frontend. It runs with your desktop permissions, so only use code you trust.",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* ({ baseDir, source }) {
      const path = yield* Path.Path;
      yield* requestFrontend(baseDir, {
        source: /^https?:\/\//i.test(source) ? source : path.resolve(yield* expandHomePath(source)),
      });
    }),
  ),
);

const statusCommand = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show which frontend the running desktop app uses."),
  Command.withHandler(({ baseDir }) => requestFrontend(baseDir, {})),
);

const restoreCommand = Command.make("restore", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Switch the running desktop app back to its bundled frontend."),
  Command.withHandler(({ baseDir }) => requestFrontend(baseDir, { source: null })),
);

export const frontendCommand = Command.make("frontend").pipe(
  Command.withDescription("Switch the running desktop app to a custom frontend, or back."),
  Command.withSubcommands([useCommand, statusCommand, restoreCommand]),
);
