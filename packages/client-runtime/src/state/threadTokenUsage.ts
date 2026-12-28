import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadTokenUsage,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { formatModelSlugName } from "@t3tools/shared/model";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

type UsageShell = Pick<EnvironmentThreadShell, "latestRun" | "runtime" | "runningSubagentCount">;

/**
 * Counts the finishes a thread's shell reports: its runs, its subagents, and the activity of a
 * provider-native subagent's own thread, which has no runs.
 */
export function createFinishCounter() {
  let previous: UsageShell | null = null;
  let finishes = 0;
  return (shell: UsageShell | null): number => {
    if (shell === null) return finishes;
    const completedAt = shell.latestRun?.completedAt ?? null;
    if (
      previous !== null &&
      ((completedAt !== null && completedAt !== previous.latestRun?.completedAt) ||
        (threadRuntimeIsActive(previous.runtime) && !threadRuntimeIsActive(shell.runtime)) ||
        (shell.runningSubagentCount ?? 0) < (previous.runningSubagentCount ?? 0))
    ) {
      finishes += 1;
    }
    previous = shell;
    return finishes;
  };
}

/**
 * A thread's token counts, read while a view shows them. Providers report a turn's tokens as it
 * ends, so only finished work makes the view read them again.
 */
export function createThreadTokenUsageAtom<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<UsageShell | null>,
) {
  return createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-token-usage",
    tag: ORCHESTRATION_V2_WS_METHODS.getThreadTokenUsage,
    // Work can finish while nothing shows the counts, so a new view always checks.
    staleTimeMs: 0,
    refreshTrigger: ({ environmentId, input }) => {
      const shell = threadShellAtom({ environmentId, threadId: input.threadId });
      const countFinishes = createFinishCounter();
      return Atom.make((get) => countFinishes(get(shell)));
    },
  });
}

export interface ThreadTokenUsageRow {
  /** Null for work whose provider did not say which model ran it. */
  readonly model: string | null;
  readonly label: string | null;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  /** Share of the thread's tokens, from 0 to 100. */
  readonly percent: number;
}

/** Rows by model, largest first. Null when nothing was counted. */
export function presentThreadTokenUsage(
  usage: OrchestrationV2ThreadTokenUsage,
  providers: ReadonlyArray<Pick<ServerProvider, "models">>,
): { readonly totalTokens: number; readonly rows: ReadonlyArray<ThreadTokenUsageRow> } | null {
  const names = new Map(
    providers.flatMap(({ models }) => models.map(({ slug, name }) => [slug, name] as const)),
  );
  const byModel = new Map<
    string | null,
    Pick<ThreadTokenUsageRow, "inputTokens" | "cachedInputTokens" | "outputTokens">
  >();
  let totalTokens = 0;
  for (const { model: id, inputTokens, cachedInputTokens, outputTokens } of usage.models) {
    // Claude reports a subagent's model under its dated release id.
    const model = id?.replace(/^(claude-.+)-\d{8}$/, "$1") ?? null;
    const known = byModel.get(model);
    totalTokens += inputTokens + outputTokens;
    byModel.set(model, {
      inputTokens: inputTokens + (known?.inputTokens ?? 0),
      cachedInputTokens: cachedInputTokens + (known?.cachedInputTokens ?? 0),
      outputTokens: outputTokens + (known?.outputTokens ?? 0),
    });
  }
  if (totalTokens === 0) return null;
  const labelOf = (model: string) => names.get(model) ?? formatModelSlugName(model);
  const labels = [...byModel.keys()].map((model) => model && labelOf(model));
  const rows = [...byModel]
    .map(([model, tokens]) => {
      const total = tokens.inputTokens + tokens.outputTokens;
      const label = model === null ? null : labelOf(model);
      return {
        model,
        // Providers can give two models one name; their ids tell them apart.
        label:
          label !== null && labels.indexOf(label) !== labels.lastIndexOf(label) ? model : label,
        ...tokens,
        totalTokens: total,
        percent: (total / totalTokens) * 100,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);
  return { totalTokens, rows };
}
