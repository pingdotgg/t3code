import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

/** client-runtime's RunStopPresentation: a Stop the provider has not finished. */
export const RunStop = Schema.Struct({
  /** `unresponsive`: the provider did not confirm the stop in time, so Force stop is offered. */
  state: Schema.Literals(["stopping", "unresponsive"]),
  runId: RunId,
  requestedAt: Schema.String,
  /** The run already ended; the Stop targeted its background work. */
  background: Schema.Boolean,
});
export type RunStop = typeof RunStop.Type;

/** One command's output as the server streams it (client-runtime's CommandOutputView). */
export const CommandOutput = Schema.Struct({
  /** Terminal text holding only SGR escapes. */
  text: Schema.String,
  truncated: Schema.Boolean,
  /** The provider kept only a preview: where it saved the rest, or null when unknown. */
  savedOutputPath: Schema.optional(Schema.NullOr(Schema.String)),
  /** False once the command settled and `text` is final. */
  running: Schema.Boolean,
});
export type CommandOutput = typeof CommandOutput.Type;
