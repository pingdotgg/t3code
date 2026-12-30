import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CopilotSessionOptions, CopilotSessionRules, CopilotSettingsDocument } from "./sdk.ts";

type Sandbox = NonNullable<NonNullable<CopilotSessionOptions["permissions"]>["sandbox"]>;

/**
 * What someone chose in Copilot's own settings that its CLI applies and the SDK leaves to the host.
 * The runtime reads the rest itself: MCP servers, plugins, hooks, instructions, subagents.
 */
export interface CopilotUserSettings {
  readonly sandbox?: Sandbox | undefined;
  readonly rules?: CopilotSessionRules | undefined;
  readonly disabledSkills: ReadonlyArray<string>;
  readonly skillDirectories: ReadonlyArray<string>;
  readonly memory: boolean;
  readonly coauthor: boolean;
  readonly imageGeneration: boolean;
  readonly programmaticToolCalling: boolean | undefined;
  /** Move to the Auto model by itself when the chosen one is rate limited. */
  readonly continueOnAutoMode: boolean;
}

const decodeStrings = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export function copilotUserSettings(document: CopilotSettingsDocument): CopilotUserSettings {
  const strings = (name: string) =>
    Option.getOrElse(decodeStrings(document[name]?.value), (): ReadonlyArray<string> => []);
  const sandbox = document.sandbox;
  const allowedUrls = strings("allowedUrls");
  const deniedUrls = strings("deniedUrls");
  const instructions = document.assistedApprovalInstructions?.value;
  const assistedApprovalInstructions =
    typeof instructions === "string" && instructions.trim() ? instructions : undefined;
  return {
    ...(isRecord(sandbox?.value) && sandbox.value.enabled === true
      ? {
          sandbox: {
            ...(isRecord(sandbox.default) ? sandbox.default : {}),
            ...sandbox.value,
            enabled: true,
          },
        }
      : {}),
    ...(allowedUrls.length > 0 || deniedUrls.length > 0 || assistedApprovalInstructions
      ? { rules: { allowedUrls, deniedUrls, assistedApprovalInstructions } }
      : {}),
    disabledSkills: strings("disabledSkills"),
    skillDirectories: strings("skillDirectories"),
    memory: document.memory?.value !== false,
    coauthor: document.includeCoAuthoredBy?.value !== false,
    imageGeneration: document.imageGeneration?.value === true,
    programmaticToolCalling:
      typeof document.programmaticToolCalling?.value === "boolean"
        ? document.programmaticToolCalling.value
        : undefined,
    continueOnAutoMode: document.continueOnAutoMode?.value === true,
  };
}
