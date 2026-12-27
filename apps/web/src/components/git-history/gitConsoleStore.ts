import { useAtomValue } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  GitConsoleEntry,
  GitHistoryMutationAction,
  GitHistoryMutationResult,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { gitHistory } from "~/state/gitHistory";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import type { HistoryTarget } from "./windows";

const MAX_CONSOLE_ENTRIES = 200;
let nextConsoleRecordSeq = 0;

export interface StoredGitConsoleRecord {
  readonly key: string;
  readonly entry: GitConsoleEntry;
}

function repoConsoleKey(target: Pick<HistoryTarget, "environmentId" | "cwd">): string {
  return JSON.stringify([target.environmentId, target.cwd]);
}

const gitConsoleEntriesFamily = Atom.family((_key: string) =>
  Atom.make<readonly StoredGitConsoleRecord[]>([]).pipe(Atom.keepAlive),
);

export function gitConsoleAtom(target: Pick<HistoryTarget, "environmentId" | "cwd">) {
  return gitConsoleEntriesFamily(repoConsoleKey(target));
}

export function appendGitConsoleEntries(
  target: Pick<HistoryTarget, "environmentId" | "cwd">,
  entries: readonly GitConsoleEntry[],
): void {
  if (entries.length === 0) return;
  const wrapped = entries.map((entry) => {
    nextConsoleRecordSeq += 1;
    return { key: `git-console-${nextConsoleRecordSeq}`, entry };
  });
  appAtomRegistry.update(gitConsoleAtom(target), (current) => {
    const merged = [...current, ...wrapped];
    return merged.length > MAX_CONSOLE_ENTRIES
      ? merged.slice(merged.length - MAX_CONSOLE_ENTRIES)
      : merged;
  });
}

export function clearGitConsoleEntries(target: Pick<HistoryTarget, "environmentId" | "cwd">): void {
  appAtomRegistry.set(gitConsoleAtom(target), []);
}

export function formatGitConsoleOutput(records: readonly StoredGitConsoleRecord[]): string {
  return records
    .map(({ entry }) => {
      const header = `[${entry.timestamp}] $ ${entry.command.join(" ")} (exit ${entry.exitCode}, ${entry.durationMs}ms)`;
      const body = [entry.stdout.trim(), entry.stderr.trim()].filter(Boolean).join("\n");
      return body ? `${header}\n${body}` : header;
    })
    .join("\n\n");
}

function recordFailureEntry(target: HistoryTarget, actionKind: string, message: string): void {
  appendGitConsoleEntries(target, [
    {
      timestamp: new Date(secondTick.getSnapshot()).toISOString(),
      durationMs: 0,
      cwd: target.cwd,
      command: ["git", actionKind],
      exitCode: 1,
      stdout: "",
      stderr: message,
    },
  ]);
}

const fallbackPermissionAtom = Atom.make(false).pipe(Atom.keepAlive);

function useGitWritePermission(environmentId: HistoryTarget["environmentId"]): boolean {
  const permissionAtom =
    gitHistory.mutate?.permissionAtom?.(environmentId) ??
    gitHistory.fetch?.permissionAtom?.(environmentId) ??
    fallbackPermissionAtom;
  return useAtomValue(permissionAtom);
}

type MutateCommandFn = (
  arg: {
    environmentId: HistoryTarget["environmentId"];
    input: { cwd: string; action: GitHistoryMutationAction };
  },
  opts: { signal: AbortSignal },
) => Promise<
  | { readonly _tag: "Success"; readonly value: GitHistoryMutationResult }
  | { readonly _tag: "Failure"; readonly cause: unknown }
>;

export function useGitMutation(target: HistoryTarget, onRefresh: () => void) {
  const gt = useGT();
  const canMutate = useGitWritePermission(target.environmentId);
  const hasMutateCommand = Boolean(gitHistory.mutate);
  const command = useAtomCommand(gitHistory.mutate ?? gitHistory.fetch, { reportFailure: false });
  const activeRef = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any in-flight Git mutation if the child window unmounts
  useEffect(() => () => activeRef.current?.abort(), []);

  const runMutation = async (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ): Promise<GitHistoryMutationResult | null> => {
    if (!hasMutateCommand || activeRef.current !== null) return null;
    const controller = new AbortController();
    activeRef.current = controller;
    setPending(true);
    const invoke = command as unknown as MutateCommandFn;
    const result = await invoke(
      { environmentId: target.environmentId, input: { cwd: target.cwd, action } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return null;
    activeRef.current = null;
    setPending(false);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result as never);
      const message = error instanceof Error ? error.message : gt("Git operation failed.");
      recordFailureEntry(target, action.kind, message);
      if (!options?.silentError) toastManager.add({ type: "error", title: message });
      return null;
    }

    appendGitConsoleEntries(target, result.value.consoleEntries);
    if (result.value.status === "ok") {
      onRefresh();
      if (options?.successMessage)
        toastManager.add({ type: "success", title: options.successMessage });
    } else if (result.value.status === "failed" && result.value.message && !options?.silentError) {
      toastManager.add({ type: "error", title: result.value.message });
    }
    return result.value;
  };

  return { canMutate, pending, runMutation };
}
