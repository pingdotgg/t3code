import type {
  OrchestrationV2CommandSummary,
  OrchestrationV2CommandSummaryChip,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { analyzeCommandLine } from "./commandLine.ts";
import { commandViewDefinitions } from "./definitions.ts";
import type {
  CommandInvocation,
  CommandMatch,
  CommandView,
  CommandViewDefinition,
} from "./types.ts";

export type { CommandInvocation, CommandView } from "./types.ts";
export { analyzeCommandLine, optionValue } from "./commandLine.ts";
export {
  gatewayCallArguments,
  gatewayService,
  gatewaySubjectArgument,
  gatewayTool,
} from "./mcpGateway.ts";

/** The most a summary may add to each command item on the wire, as UTF-8 bytes of its JSON. */
export const MAX_COMMAND_SUMMARY_BYTES = 300;

// Mirrors MAX_ON_DEMAND_BYTES in the server's wire projection: larger output is never sent whole.
const MAX_PARSED_OUTPUT_BYTES = 256 * 1024;

// The contract's string length caps on a summary.
const MAX_SUBJECT_LENGTH = 80;
const MAX_SERVICE_LENGTH = 24;
const MAX_VALUE_LENGTH = 40;
const ELLIPSIS = "…";

const programs = new Set(commandViewDefinitions.map((definition) => definition.program));
const utf8 = new TextEncoder();

export interface CommandSummaryInput {
  readonly command: string;
  readonly output: string | undefined;
  readonly exitCode: number | undefined;
  readonly running: boolean;
}

interface ResolvedCommand {
  readonly definition: CommandViewDefinition;
  readonly invocation: CommandInvocation;
  readonly match: CommandMatch;
}

function resolveCommand(command: string): ResolvedCommand | undefined {
  const invocation = analyzeCommandLine(command);
  if (invocation === null || !programs.has(invocation.program)) return undefined;
  for (const definition of commandViewDefinitions) {
    if (definition.program !== invocation.program) continue;
    const match = definition.match(invocation);
    if (match !== null) return { definition, invocation, match };
  }
  return undefined;
}

// UTF-8 never takes fewer bytes than UTF-16 code units, nor more than three per unit.
function exceedsParseCap(output: string): boolean {
  if (output.length > MAX_PARSED_OUTPUT_BYTES) return true;
  if (output.length * 3 <= MAX_PARSED_OUTPUT_BYTES) return false;
  return utf8.encode(output).byteLength > MAX_PARSED_OUTPUT_BYTES;
}

function parseJson(output: string | undefined): unknown {
  if (output === undefined || exceedsParseCap(output)) return undefined;
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
}

function expectsJsonOutput({ definition, invocation }: ResolvedCommand): boolean {
  return !invocation.shaped && (definition.acceptsOutput?.(invocation) ?? invocation.asksForJson);
}

function decodeView(
  definition: CommandViewDefinition,
  output: string | undefined,
): CommandView | undefined {
  const json = parseJson(output);
  return json === undefined ? undefined : definition.decode(json);
}

const decodeErrorOutput = Schema.decodeUnknownOption(
  Schema.Struct({
    msg: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    error: Schema.optional(
      Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]),
    ),
  }),
);

function errorMessage(output: string | undefined): string | undefined {
  const json = parseJson(output);
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const fields = Option.getOrUndefined(decodeErrorOutput(json));
  if (fields === undefined) return undefined;
  const error = typeof fields.error === "string" ? fields.error : fields.error?.message;
  return [fields.msg, fields.message, error]
    .map((candidate) => candidate?.trim())
    .find((candidate) => candidate !== undefined && candidate.length > 0);
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let end = Math.max(0, maxLength - ELLIPSIS.length);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end) + ELLIPSIS;
}

const encodedBytes = (summary: OrchestrationV2CommandSummary) =>
  utf8.encode(JSON.stringify(summary)).byteLength;

function buildSummary(
  match: CommandMatch,
  subject: string | undefined,
  chips: ReadonlyArray<OrchestrationV2CommandSummaryChip>,
): OrchestrationV2CommandSummary {
  let fittedSubject = subject === undefined ? undefined : truncate(subject, MAX_SUBJECT_LENGTH);
  const service =
    match.service === undefined ? undefined : truncate(match.service, MAX_SERVICE_LENGTH);
  const fittedChips = chips
    .slice(0, 3)
    .map((chip) =>
      chip.value === undefined ? chip : { ...chip, value: truncate(chip.value, MAX_VALUE_LENGTH) },
    );
  const assemble = (): OrchestrationV2CommandSummary => ({
    view: match.view,
    ...(fittedSubject === undefined ? {} : { subject: fittedSubject }),
    ...(service === undefined ? {} : { service }),
    chips: fittedChips,
  });

  let summary = assemble();
  while (encodedBytes(summary) > MAX_COMMAND_SUMMARY_BYTES && fittedChips.length > 0) {
    fittedChips.pop();
    summary = assemble();
  }
  while (encodedBytes(summary) > MAX_COMMAND_SUMMARY_BYTES && fittedSubject !== undefined) {
    fittedSubject =
      fittedSubject.length <= ELLIPSIS.length
        ? undefined
        : truncate(fittedSubject, fittedSubject.length - 1);
    summary = assemble();
  }
  return summary;
}

/**
 * The typed summary a command row shows, or undefined when the command is not a single known
 * subcommand. Chips require complete, unshaped JSON output. A failed command gets at most one
 * error chip.
 */
export function summarizeCommandExecution(
  input: CommandSummaryInput,
): OrchestrationV2CommandSummary | undefined {
  const resolved = resolveCommand(input.command);
  if (resolved === undefined) return undefined;
  const { definition, match } = resolved;
  if (input.running || !expectsJsonOutput(resolved)) return buildSummary(match, match.subject, []);
  if (input.exitCode !== undefined && input.exitCode !== 0) {
    const message = errorMessage(input.output);
    const chips: OrchestrationV2CommandSummaryChip[] =
      message === undefined ? [] : [{ fact: "error", value: message, tone: "error" }];
    return buildSummary(match, match.subject, chips);
  }
  const view = decodeView(definition, input.output);
  if (view === undefined) return buildSummary(match, match.subject, []);
  const subject = match.subject ?? definition.subject?.(view);
  return buildSummary(match, subject, definition.chips(view));
}

/** The decoded view for a settled, successful command's complete output, when it has one. */
export function parseCommandView(command: string, output: string): CommandView | undefined {
  const resolved = resolveCommand(command);
  return resolved === undefined || !expectsJsonOutput(resolved)
    ? undefined
    : decodeView(resolved.definition, output);
}
