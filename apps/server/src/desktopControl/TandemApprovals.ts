/**
 * The check on steps that can't be undone (docs/internals/26_tandem-turns-redesign.md): a bubble's
 * call of one of The Hub's own tools runs only with an approval on record. The live session keeps
 * the records; no tool can write one.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemIrreversibleAction } from "@t3tools/contracts/tandemSession";
import { ClientServerSettingsPatch, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as NodeUtil from "node:util";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";

/** It changes access only with some patches, so its check reads the settings. */
export const SETTINGS_UPDATE = "t3_settings_update";

/** The Hub's tools that send, delete or change access. */
const IRREVERSIBLE_TOOLS: Readonly<Record<string, TandemIrreversibleAction>> = {
  t3_messaging_send: "send",
  slack_send_message: "send",
  t3_bot_message: "send",
  t3_bot_message_owner: "send",
  t3_thread_send_attachments: "send",
  t3_feedback: "send",
  create_issue: "send",
  comment_on_issue: "send",
  pull_request_create: "send",
  pull_request_respond: "send",
  pull_request_review: "send",
  t3_project_delete: "delete",
  delete_scheduled_task: "delete",
  t3_widget_delete: "delete",
  t3_bot_forget: "delete",
  t3_environment_link: "change-access",
  t3_environment_unlink: "change-access",
  t3_mcp_server_update: "change-access",
};

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const decodePatch = Schema.decodeUnknownOption(ClientServerSettingsPatch);

/** A secret from the user's card is filled in when the patch is saved, so any text will do here. */
const withoutSecretRefs = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutSecretRefs)
    : !isRecord(value)
      ? value
      : Object.hasOwn(value, "secretRef")
        ? "secret"
        : Object.fromEntries(
            Object.entries(value).map(([key, one]) => [key, withoutSecretRefs(one)]),
          );

/** Which servers agents can call and what they may do there, and the two that switch these checks off. */
const accessIn = (settings: ServerSettings) => ({
  servers: settings.mcpServers,
  projects: Object.entries(settings.projectSettingsOverrides).flatMap(([id, { mcpServers }]) =>
    Object.keys(mcpServers ?? {}).length === 0 ? [] : [[id, mcpServers]],
  ),
  off: settings.disabledAgentMcpServers,
  remembered: settings.codexMcpToolApprovals,
  checks: [settings.enableDesktopControl, settings.tandemLiveSession],
});

const changesAccess = (patch: unknown, current: ServerSettings | undefined) => {
  if (current === undefined) return true;
  const filled = withoutSecretRefs(patch);
  const decoded = Option.getOrUndefined(decodePatch(filled));
  // The settings tool refuses a patch it can't read, unless only the real secret makes it readable.
  if (decoded === undefined) return !NodeUtil.isDeepStrictEqual(filled, patch);
  return !NodeUtil.isDeepStrictEqual(
    accessIn(current),
    accessIn(applyServerSettingsPatch(current, decoded)),
  );
};

/** What a tool call does that can't be undone. `elsewhere`: it runs on a linked machine. */
export const irreversibleAction = (
  tool: string,
  input: unknown,
  elsewhere: boolean,
  /** What the server's settings are now, where they can be read. */
  settings: ServerSettings | undefined,
): TandemIrreversibleAction | undefined => {
  if (Object.hasOwn(IRREVERSIBLE_TOOLS, tool)) return IRREVERSIBLE_TOOLS[tool];
  // Here, sendToThread checks for itself, as only it knows whether the target is another thread.
  if (tool === "t3_thread_send") return elsewhere ? "send" : undefined;
  if (tool === SETTINGS_UPDATE && isRecord(input) && changesAccess(input["patch"], settings)) {
    return "change-access";
  }
  return undefined;
};

/**
 * Whether a failed call certainly did nothing: its handler never ran, or Ping refused the message.
 * Any other failure can come after the step itself, and other tools' codes don't tell the two apart.
 */
export const neverHappened = (
  tool: string,
  { started = false, code }: { readonly started?: boolean; readonly code?: string | undefined },
) =>
  !started ||
  (tool === "t3_messaging_send" && (code === "invalid_request" || code === "capability_denied"));

export interface StepCall {
  readonly threadId: ThreadId;
  readonly action: TandemIrreversibleAction;
  readonly tool: string;
  /** What the tool was called with. For the orchestrator only, never for a log. */
  readonly input: unknown;
}

/**
 * `free`: not a bubble's call, so nothing to check. `off-board`: refused, and the session no longer
 * knows the bubble, so it can't ask about it.
 */
export type Verdict = "free" | "approved" | "refused" | "off-board";

const NOT_APPROVED =
  "Not done: this can't be undone, and the user has not approved it yet. Tandem knows what you want to do and asks them if it has to. Don't try another way. Tell them with tandem_speak_reply what is ready if you haven't, then end your turn: once they approve, you get a message that starts with [Approved by the user].";

const OFF_BOARD =
  "Not done: this can't be undone, and it needs the user's approval, which nobody can give here: this work is no longer on Tandem's board, as after The Hub restarts. Don't try another way. Tell them with tandem_speak_reply what is ready and that they can ask Tandem for it again, then end your turn.";

/** What a bubble reads instead of its step, unless it may take it. */
export const refusal = (verdict: Verdict): string | undefined =>
  verdict === "refused" ? NOT_APPROVED : verdict === "off-board" ? OFF_BOARD : undefined;

interface Answers {
  readonly check: (call: StepCall) => Effect.Effect<Verdict>;
  readonly undone: (call: StepCall) => Effect.Effect<void>;
  readonly declined: (approvalId: string) => Effect.Effect<void>;
}

export class TandemApprovals extends Context.Service<
  TandemApprovals,
  {
    /** The session answers the checks from now on. */
    readonly serve: (answers: Answers) => Effect.Effect<void>;
    readonly check: (call: StepCall) => Effect.Effect<Verdict>;
    /** A call that was approved failed, so its step was not done. */
    readonly undone: (call: StepCall) => Effect.Effect<void>;
    /** The user said no to an approval without a word: they closed the window it stood beside. */
    readonly declined: (approvalId: string) => Effect.Effect<void>;
    /** A version of an approval is on screen. */
    readonly shown: (approvalId: string, version: number) => Effect.Effect<void>;
    /** The version of each approval that was on screen at a time, in ms since the epoch. */
    readonly seen: Effect.Effect<(approvalId: string, at: number) => number | undefined>;
  }
>()("t3/desktopControl/TandemApprovals") {}

const make = Effect.gen(function* () {
  const record = yield* TandemTelemetry.recorder;
  const session = yield* Ref.make<Answers>({
    check: () => Effect.succeed("free"),
    undone: () => Effect.void,
    declined: () => Effect.void,
  });
  const sightings = yield* Ref.make<
    ReadonlyArray<{ readonly approvalId: string; readonly version: number; readonly at: number }>
  >([]);

  return TandemApprovals.of({
    serve: Effect.fn("TandemApprovals.serve")((answers) => Ref.set(session, answers)),
    check: Effect.fn("TandemApprovals.check")((call) =>
      Effect.flatMap(Ref.get(session), ({ check }) => check(call)).pipe(
        Effect.tap((verdict) =>
          verdict === "free"
            ? Effect.void
            : record("tandem.step.checked", { action: call.action, verdict }),
        ),
      ),
    ),
    undone: Effect.fn("TandemApprovals.undone")((call) =>
      Effect.flatMap(Ref.get(session), ({ undone }) => undone(call)).pipe(
        Effect.andThen(
          record("tandem.step.checked", { action: call.action, verdict: "approved", undone: true }),
        ),
      ),
    ),
    declined: Effect.fn("TandemApprovals.declined")((approvalId) =>
      Effect.flatMap(Ref.get(session), ({ declined }) => declined(approvalId)),
    ),
    shown: Effect.fn("TandemApprovals.shown")(function* (approvalId, version) {
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(sightings, (all) => [...all.slice(-200), { approvalId, version, at }]);
    }),
    seen: Effect.map(Ref.get(sightings), (all) => (approvalId: string, at: number) => {
      const own = all.filter((one) => one.approvalId === approvalId);
      // A yes from just before the first one appeared can only mean that one.
      return (own.findLast((one) => one.at <= at) ?? own[0])?.version;
    }),
  });
});

export const layer = Layer.effect(TandemApprovals, make);
