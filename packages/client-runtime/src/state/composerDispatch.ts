// oxlint-disable effecttsgo/global-timers -- The composer prewarm timer runs in UI clients outside an Effect runtime.
import { isClearComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";

import type {
  EnvironmentId,
  OrchestrationV2PrewarmThreadInput,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { scopedThreadKey } from "../environment/scoped.ts";
import { runAtomCommand, type AtomCommand } from "./runtime.ts";
import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(input: {
  readonly text: string;
  /** The text a send reads `/feedback` and `/clear` from, when it strips more than `text`. */
  readonly commandText?: string;
  readonly holdsOnlyText: boolean;
  readonly sideChat: boolean;
  readonly usageLimits: boolean;
  readonly codexFeedback: boolean;
  readonly freshSession: boolean;
}): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  if (!input.holdsOnlyText) return false;
  const commandText = input.commandText ?? input.text;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(commandText) !== null) ||
    (input.freshSession && isClearComposerCommand(commandText))
  );
}

const COMPOSER_PREWARM_DELAY_MS = 1_500;
const COMPOSER_PREWARM_COOLDOWN_MS = 60_000;

const coolingDown = new Set<string>();

/** Asks the server to reopen an idle thread's provider session soon after typing starts. */
export function createComposerSessionPrewarm(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: OrchestrationV2PrewarmThreadInput },
    void,
    unknown
  >,
) {
  let pending: { key: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const cancel = (key?: string | null) => {
    if (!pending || (key !== undefined && pending.key !== key)) return;
    clearTimeout(pending.timer);
    pending = undefined;
  };
  return {
    cancel,
    onInput: (target: ScopedThreadRef | null, text: string) => {
      if (!target || !text.trim()) return cancel();
      const key = scopedThreadKey(target);
      if (pending?.key === key) return;
      cancel();
      if (coolingDown.has(key)) return;
      const timer = setTimeout(() => {
        pending = undefined;
        if (coolingDown.has(key)) return;
        coolingDown.add(key);
        setTimeout(() => coolingDown.delete(key), COMPOSER_PREWARM_COOLDOWN_MS);
        void runAtomCommand(
          registry,
          command,
          { environmentId: target.environmentId, input: { threadId: target.threadId } },
          { reportFailure: false, reportDefect: false },
        );
      }, COMPOSER_PREWARM_DELAY_MS);
      pending = { key, timer };
    },
  };
}
