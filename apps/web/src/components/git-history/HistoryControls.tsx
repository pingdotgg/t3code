import { useAtomValue } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { gitHistory } from "~/state/gitHistory";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { appendGitConsoleEntries } from "./gitConsoleStore";
import type { HistoryTarget } from "./windows";

export function HistorySelect(props: {
  label: string;
  value: string;
  choices: readonly { value: string; label: string }[];
  container: HTMLElement;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="sm" aria-label={props.label}>
        <SelectValue>{props.choices.find((item) => item.value === props.value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectPopup container={props.container}>
        {props.choices.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function HistoryNotice({ message, retry }: { message: string; retry?: () => void }) {
  const gt = useGT();
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-muted-foreground"
    >
      <span>{message}</span>
      {retry ? (
        <Button size="sm" variant="outline" onClick={retry}>
          {gt("Retry")}
        </Button>
      ) : null}
    </div>
  );
}

export function usePopOutDiffShortcut(
  rootRef: RefObject<HTMLElement | null>,
  resolvedPath: string | null,
  onPopOut: (filePath: string) => void,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds Mod+D inside the Git window to open or raise standalone DiffReview
  useEffect(() => {
    const node = rootRef.current;
    const win = node?.ownerDocument.defaultView;
    if (!node || !win || !resolvedPath) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "d"
      ) {
        event.preventDefault();
        onPopOut(resolvedPath);
      }
    };
    win.addEventListener("keydown", onKeyDown);
    return () => win.removeEventListener("keydown", onKeyDown);
  });
}

export function useFetchCommand(target: HistoryTarget, onRefresh: () => void) {
  const gt = useGT();
  const canFetch = useAtomValue(gitHistory.fetch.permissionAtom(target.environmentId));
  const runFetch = useAtomCommand(gitHistory.fetch, { reportFailure: false });
  const activeRef = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active fetch when the Log tab unmounts
  useEffect(() => () => activeRef.current?.abort(), []);

  const fetchRemote = async (remote: string) => {
    if (activeRef.current !== null) return;
    const controller = new AbortController();
    activeRef.current = controller;
    setPending(true);
    const startedAt = new Date(secondTick.getSnapshot()).toISOString();
    const startPerf = performance.now();
    const result = await runFetch(
      {
        environmentId: target.environmentId,
        input: { cwd: target.cwd, ...(remote === "*" ? {} : { remote }) },
      },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    activeRef.current = null;
    setPending(false);
    const durationMs = Math.max(0, Math.round(performance.now() - startPerf));

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const msgText = error instanceof Error ? error.message : gt("Fetch failed.");
      appendGitConsoleEntries(target, [
        {
          timestamp: startedAt,
          durationMs,
          cwd: target.cwd,
          command: ["git", "fetch", remote],
          exitCode: 1,
          stdout: "",
          stderr: msgText,
        },
      ]);
      toastManager.add({ type: "error", title: msgText });
      return;
    }

    const failed = result.value.filter((item) => item.error !== null);
    appendGitConsoleEntries(
      target,
      result.value.map((item) => ({
        timestamp: startedAt,
        durationMs,
        cwd: target.cwd,
        command: ["git", "fetch", item.remote],
        exitCode: item.error ? 1 : 0,
        stdout: item.error ? "" : "Fetched successfully",
        stderr: item.error ?? "",
      })),
    );
    toastManager.add(
      failed.length > 0
        ? {
            type: "error",
            title: failed.map((item) => `${item.remote}: ${item.error}`).join(" · "),
          }
        : { type: "success", title: gt("Fetch completed.") },
    );
    onRefresh();
  };

  return { canFetch, pending, fetchRemote };
}
