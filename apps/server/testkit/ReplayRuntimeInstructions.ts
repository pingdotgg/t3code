import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { CUE_PRODUCT_NAME } from "@t3tools/shared/cueIdentity";

export function materializeReplayTranscriptRuntimeInstructions(
  transcript: ProviderReplayTranscript,
  runtime: { readonly driver: ProviderDriverKind; readonly model: string },
): ProviderReplayTranscript {
  if (runtime.driver === "muse") return rebrandMuseRuntimeInstructions(transcript);
  const harness =
    runtime.driver === "cursor"
      ? "Cursor"
      : runtime.driver === "kiro"
        ? "Kiro"
        : runtime.driver === "acpRegistry"
          ? "acpRegistry"
          : runtime.driver === "fx"
            ? "fx"
            : undefined;
  if (harness === undefined) return transcript;
  // The notes name the model and effort, so each prompt expects the ones its session runs with.
  const sessionModels = new Map<unknown, string>();
  // ACP sessions report effort as the current value of their thought-level config option.
  const sessionEfforts = new Map<unknown, string>();
  let lastRequestSessionId: unknown;
  // The runtime drops a config write's result when the agent pushed an update while it was in flight.
  let configUpdates = 0;
  let configUpdatesAtWrite: number | undefined;
  const notesFor = (sessionId: unknown) =>
    buildRuntimeInstructions({
      harness,
      model: sessionModels.get(sessionId) ?? runtime.model,
      reasoningEffort: sessionEfforts.get(sessionId),
    });
  // Like the adapter: notes go out until a prompt carrying that text succeeds, and a new runtime
  // or compaction resets that. Not mirrored, as no recording has them: Copilot compaction events,
  // child-session compactions, and ACP v2 prompts that settle through an idle `state_update`.
  const deliveredNotes = new Map<unknown, string>();
  // A prompt's success records delivery only if no compaction completed after it was sent.
  const compactionCounts = new Map<unknown, number>();
  const completedCompactionIds = new Set<string>();
  // A turn that completes with a compaction still open projects it as completed.
  const openCompactions = new Map<unknown, Set<unknown>>();
  const markCompacted = (sessionId: unknown, compactionId?: unknown) => {
    if (typeof compactionId === "string") {
      const key = `${String(sessionId)}\u0000${compactionId}`;
      if (completedCompactionIds.has(key)) return;
      completedCompactionIds.add(key);
    }
    deliveredNotes.delete(sessionId);
    compactionCounts.set(sessionId, (compactionCounts.get(sessionId) ?? 0) + 1);
  };
  let pendingPrompt:
    | {
        readonly sessionId: unknown;
        /** The runtime notes the prompt carried, if any. */
        readonly notes: string | undefined;
        readonly compactionsAtSend: number;
      }
    | undefined;
  let pendingKiroCompact: { readonly sessionId: unknown } | undefined;
  const cursorSessionKey = "cursor";
  let cursorAgentId: string | undefined;
  let interruptedCursorNotes:
    | {
        readonly agentId: string | undefined;
        readonly notes: string;
      }
    | undefined;
  let pendingCursorRun:
    | {
        readonly notes: string | undefined;
        readonly compact: boolean;
        compacted: boolean;
      }
    | undefined;

  return {
    ...transcript,
    entries: transcript.entries.map((entry) => {
      if (entry.type === "emit_inbound") {
        const frame = asFrame(entry.frame);
        if (runtime.driver === "cursor") {
          if (
            (frame?.type === "agent.opened" || frame?.type === "run.started") &&
            typeof frame.agentId === "string"
          ) {
            cursorAgentId = frame.agentId;
          }
          const cursorUpdate =
            frame?.type === "interaction.update" && isRecord(frame.update)
              ? frame.update
              : undefined;
          if (cursorUpdate?.type === "summary-completed" && cursorUpdate.failed !== true) {
            deliveredNotes.delete(cursorSessionKey);
            if (interruptedCursorNotes?.agentId === cursorAgentId) {
              interruptedCursorNotes = undefined;
            }
            if (pendingCursorRun !== undefined) pendingCursorRun.compacted = true;
          }
          if (frame?.type === "run.completed" && pendingCursorRun !== undefined) {
            const status = isRecord(frame.result) ? frame.result.status : undefined;
            if (pendingCursorRun.compact) {
              deliveredNotes.delete(cursorSessionKey);
            } else if (
              status === "finished" &&
              !pendingCursorRun.compacted &&
              pendingCursorRun.notes !== undefined
            ) {
              deliveredNotes.set(cursorSessionKey, pendingCursorRun.notes);
              interruptedCursorNotes = undefined;
            } else if (status !== "finished") {
              if (pendingCursorRun.notes !== undefined) {
                deliveredNotes.delete(cursorSessionKey);
              }
              interruptedCursorNotes =
                status === "cancelled" &&
                !pendingCursorRun.compacted &&
                pendingCursorRun.notes !== undefined
                  ? { agentId: cursorAgentId, notes: pendingCursorRun.notes }
                  : undefined;
            }
            pendingCursorRun = undefined;
          }
          return entry;
        }
        if (frame?.kind === "response" && frame.method === "session/prompt" && pendingPrompt) {
          const stopReason = isRecord(frame.result) ? frame.result.stopReason : undefined;
          const delivered =
            frame.error === undefined &&
            stopReason !== "cancelled" &&
            stopReason !== "refusal" &&
            stopReason !== "error";
          const open = openCompactions.get(pendingPrompt.sessionId);
          if (delivered && open !== undefined && open.size > 0) {
            openCompactions.delete(pendingPrompt.sessionId);
            markCompacted(pendingPrompt.sessionId);
          }
          if (
            delivered &&
            pendingPrompt.notes !== undefined &&
            (compactionCounts.get(pendingPrompt.sessionId) ?? 0) === pendingPrompt.compactionsAtSend
          ) {
            deliveredNotes.set(pendingPrompt.sessionId, pendingPrompt.notes);
          }
          pendingPrompt = undefined;
        }
        if (
          frame?.kind === "response" &&
          frame.method === "_kiro/session/compact" &&
          pendingKiroCompact
        ) {
          // Kiro's adapter accepts only `{ success: true }`.
          if (isRecord(frame.result) && frame.result.success === true) {
            markCompacted(pendingKiroCompact.sessionId);
          }
          pendingKiroCompact = undefined;
        }
        const update =
          frame?.method === "session/update" && isRecord(frame.params)
            ? frame.params.update
            : undefined;
        if (isRecord(update) && update.sessionUpdate === "config_option_update") configUpdates++;
        const isConfigWriteResult =
          frame?.kind === "response" && frame.method === "session/set_config_option";
        const supersededWrite = isConfigWriteResult && configUpdatesAtWrite !== configUpdates;
        if (isConfigWriteResult) configUpdatesAtWrite = undefined;
        // Like the runtime, a setup or config response without options leaves the session none.
        const configOptions =
          frame?.kind === "response" &&
          !supersededWrite &&
          isRecord(frame.result) &&
          typeof frame.method === "string" &&
          CONFIG_RESPONSE_METHODS.has(frame.method)
            ? {
                sessionId: frame.result.sessionId ?? lastRequestSessionId,
                options: Array.isArray(frame.result.configOptions)
                  ? frame.result.configOptions
                  : [],
              }
            : isRecord(update) &&
                update.sessionUpdate === "config_option_update" &&
                Array.isArray(update.configOptions) &&
                isRecord(frame?.params)
              ? { sessionId: frame.params.sessionId, options: update.configOptions }
              : undefined;
        if (configOptions !== undefined) {
          const thoughtLevel = configOptions.options.find(
            (option: unknown) =>
              isRecord(option) && option.type === "select" && option.category === "thought_level",
          );
          if (isRecord(thoughtLevel) && typeof thoughtLevel.currentValue === "string") {
            sessionEfforts.set(configOptions.sessionId, thoughtLevel.currentValue);
          } else {
            sessionEfforts.delete(configOptions.sessionId);
          }
        }
        if (
          isRecord(update) &&
          update.sessionUpdate === "compaction_update" &&
          isRecord(frame?.params)
        ) {
          const sessionId = frame.params.sessionId;
          const open = openCompactions.get(sessionId) ?? new Set<unknown>();
          if (update.status === "in_progress") {
            openCompactions.set(sessionId, open.add(update.compactionId));
          } else {
            open.delete(update.compactionId);
          }
          if (update.status === "completed") markCompacted(sessionId, update.compactionId);
        }
        return entry;
      }
      if (entry.type !== "expect_outbound") return entry;
      const frame = entry.frame;
      if (typeof frame !== "object" || frame === null) return entry;
      if (runtime.driver === "cursor" && "type" in frame) {
        if (frame.type === "agent.close") {
          deliveredNotes.clear();
          cursorAgentId = undefined;
          interruptedCursorNotes = undefined;
          pendingCursorRun = undefined;
          return entry;
        }
        if (frame.type === "run.resume") {
          pendingCursorRun = {
            notes:
              interruptedCursorNotes !== undefined &&
              interruptedCursorNotes.agentId === cursorAgentId
                ? interruptedCursorNotes.notes
                : undefined,
            compact: false,
            compacted: false,
          };
          return entry;
        }
        if (frame.type === "run.start") {
          if (
            ("summarize" in frame && frame.summarize === true) ||
            ("message" in frame &&
              typeof frame.message === "string" &&
              frame.message.trim() === "/compress")
          ) {
            deliveredNotes.delete(cursorSessionKey);
            pendingCursorRun = { notes: undefined, compact: true, compacted: false };
            return entry;
          }
          if ("message" in frame && typeof frame.message === "string") {
            const options =
              "options" in frame && isRecord(frame.options) ? frame.options : undefined;
            const model =
              isRecord(options?.model) && typeof options.model.id === "string"
                ? options.model.id
                : runtime.model;
            const params = isRecord(options?.model) ? options.model.params : undefined;
            const effortParam = Array.isArray(params)
              ? params.find(
                  (param) =>
                    isRecord(param) &&
                    typeof param.id === "string" &&
                    ["effort", "reasoning", "reasoning_effort"].includes(param.id),
                )
              : undefined;
            const expected = buildRuntimeInstructions({
              harness,
              model,
              reasoningEffort:
                isRecord(effortParam) && typeof effortParam.value === "string"
                  ? effortParam.value
                  : undefined,
            });
            const recorded = frame.message.endsWith(expected);
            const resend = !recorded && deliveredNotes.get(cursorSessionKey) !== expected;
            interruptedCursorNotes = undefined;
            pendingCursorRun = {
              notes: recorded || resend ? expected : undefined,
              compact: false,
              compacted: false,
            };
            if (!resend) return entry;
            return {
              ...entry,
              frame: {
                ...frame,
                message: frame.message.length === 0 ? expected : `${frame.message}\n\n${expected}`,
              },
            };
          }
        }
        return entry;
      }
      if (
        "method" in frame &&
        (frame.method === "session/close" || frame.method === "initialize")
      ) {
        // A closed or restarted session comes back in a new runtime, which resends the instructions.
        deliveredNotes.clear();
        completedCompactionIds.clear();
        openCompactions.clear();
        pendingPrompt = undefined;
        pendingKiroCompact = undefined;
        return entry;
      }
      const params = "params" in frame && isRecord(frame.params) ? frame.params : undefined;
      if (params !== undefined && "sessionId" in params) lastRequestSessionId = params.sessionId;
      if ("method" in frame && frame.method === "session/set_config_option") {
        configUpdatesAtWrite = configUpdates;
      }
      const selectedModel =
        "method" in frame && frame.method === "session/set_config_option"
          ? params?.configId === "model"
            ? params.value
            : undefined
          : "method" in frame && frame.method === "session/set_model"
            ? params?.modelId
            : undefined;
      if (typeof selectedModel === "string") {
        sessionModels.set(params?.sessionId, selectedModel);
        return entry;
      }
      if (
        "method" in frame &&
        frame.method === "_kiro/session/compact" &&
        "params" in frame &&
        typeof frame.params === "object" &&
        frame.params !== null &&
        "sessionId" in frame.params
      ) {
        // Once it succeeds, Kiro's native compaction makes the next prompt resend them.
        pendingKiroCompact = { sessionId: frame.params.sessionId };
        return entry;
      }
      if (
        "method" in frame &&
        frame.method === "session/prompt" &&
        "params" in frame &&
        typeof frame.params === "object" &&
        frame.params !== null &&
        "prompt" in frame.params &&
        Array.isArray(frame.params.prompt)
      ) {
        const promptSessionId = "sessionId" in frame.params ? frame.params.sessionId : undefined;
        const prompt: ReadonlyArray<unknown> = frame.params.prompt;
        const firstText = promptPartText(prompt[0])?.trim();
        // Like the adapter, native slash commands go out without instructions.
        if (firstText?.startsWith("/") === true) {
          pendingPrompt = {
            sessionId: promptSessionId,
            notes: undefined,
            compactionsAtSend: compactionCounts.get(promptSessionId) ?? 0,
          };
          return entry;
        }
        const recordedText = promptPartText(prompt.at(-1));
        // Cue: recordings carry upstream's product name in their notes.
        const lastText =
          recordedText?.startsWith("<runtime_info>") === true
            ? recordedText.replaceAll("T3 Code", CUE_PRODUCT_NAME)
            : recordedText;
        const expected = notesFor(promptSessionId);
        // A recording that switched models mid-thread already carries the
        // instructions for the model each prompt ran on, in upstream's product name.
        const recordedNotes =
          lastText === expected || lastText?.startsWith("<runtime_info>") === true
            ? lastText
            : undefined;
        const resend =
          recordedNotes === undefined && deliveredNotes.get(promptSessionId) !== expected;
        pendingPrompt = {
          sessionId: promptSessionId,
          // Recorders normalize the notes they keep, so a recorded block stands for this model's.
          notes: recordedNotes !== undefined || resend ? expected : undefined,
          compactionsAtSend: compactionCounts.get(promptSessionId) ?? 0,
        };
        if (!resend) {
          return lastText === recordedText
            ? entry
            : {
                ...entry,
                frame: {
                  ...frame,
                  params: {
                    ...frame.params,
                    prompt: [
                      ...prompt.slice(0, -1),
                      { ...(prompt.at(-1) as Record<string, unknown>), text: lastText },
                    ],
                  },
                },
              };
        }
        return {
          ...entry,
          frame: {
            ...frame,
            params: { ...frame.params, prompt: [...prompt, { type: "text", text: expected }] },
          },
        };
      }
      return entry;
    }),
  };
}

/**
 * Upstream recorded the Muse fixtures with its own product name in each turn's
 * runtime instructions; Cue's instructions name Cue.
 */
function rebrandMuseRuntimeInstructions(
  transcript: ProviderReplayTranscript,
): ProviderReplayTranscript {
  return {
    ...transcript,
    entries: transcript.entries.map((entry) => {
      if (entry.type !== "expect_outbound") return entry;
      const frame = entry.frame;
      if (
        typeof frame !== "object" ||
        frame === null ||
        !("method" in frame) ||
        frame.method !== "turn/start" ||
        !("params" in frame) ||
        typeof frame.params !== "object" ||
        frame.params === null ||
        !("input" in frame.params) ||
        !Array.isArray(frame.params.input)
      ) {
        return entry;
      }
      const input: ReadonlyArray<unknown> = frame.params.input;
      return {
        ...entry,
        frame: {
          ...frame,
          params: {
            ...frame.params,
            input: input.map((part) =>
              typeof part === "object" &&
              part !== null &&
              "type" in part &&
              part.type === "text" &&
              "text" in part &&
              typeof part.text === "string" &&
              part.text.startsWith("<runtime_info>")
                ? { ...part, text: part.text.replaceAll("T3 Code", CUE_PRODUCT_NAME) }
                : part,
            ),
          },
        },
      };
    }),
  };
}

const CONFIG_RESPONSE_METHODS = new Set([
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/set_config_option",
]);

function promptPartText(part: unknown): string | undefined {
  return typeof part === "object" &&
    part !== null &&
    "type" in part &&
    part.type === "text" &&
    "text" in part &&
    typeof part.text === "string"
    ? part.text
    : undefined;
}

type ReplayFrame = {
  readonly kind?: unknown;
  readonly type?: unknown;
  readonly agentId?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly update?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asFrame(value: unknown): ReplayFrame | undefined {
  return isRecord(value) ? value : undefined;
}
