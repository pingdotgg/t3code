import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./doctor.ts"));

const doctorFlags = {
  ...projectLocationFlags,
  fix: Flag.Boolean("fix").pipe(
    Flag.withDescription("Apply the recommended repairs without prompting."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show the repairs without changing anything, even with --fix."),
    Flag.withDefault(false),
  ),
};
export type DoctorFlags = Command.Command.Config.Infer<typeof doctorFlags>;

export const doctorCommand = Command.make("doctor", doctorFlags).pipe(
  Command.withDescription(
    "Inspect this T3 Code data directory and repair it. Pauses and restarts the background service as needed.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.doctor(flags))),
);
