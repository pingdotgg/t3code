import type { GitHubActionsJobLog } from "@t3tools/contracts";
import { msg, T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import { serializeCodeBlockToMarkdown } from "../../markdown-clipboard";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const MAX_SELECTION_CHARS = 8_000;

export function GitHubActionsLogExcerpt(props: {
  readonly log: GitHubActionsJobLog;
  readonly draftTarget: ComposerThreadTarget;
  readonly jobUrl: string;
}) {
  const gt = useGT();
  const output = useRef<HTMLTextAreaElement>(null);
  const [selectionLength, setSelectionLength] = useState(0);
  const selectionTooLong = selectionLength > MAX_SELECTION_CHARS;
  const hasOutput = props.log.text.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Native textarea events report selection changes even when the log is read-only.
  useEffect(() => {
    if (!hasOutput) return;
    const field = output.current;
    if (field === null) return;
    const updateSelection = () => {
      const { selectionStart, selectionEnd, value } = field;
      const length = selectionEnd - selectionStart;
      setSelectionLength(
        length > MAX_SELECTION_CHARS || value.slice(selectionStart, selectionEnd).trim()
          ? length
          : 0,
      );
    };
    field.addEventListener("select", updateSelection);
    field.addEventListener("selectionchange", updateSelection);
    return () => {
      field.removeEventListener("select", updateSelection);
      field.removeEventListener("selectionchange", updateSelection);
    };
  }, [hasOutput]);

  const addSelection = () => {
    const field = output.current;
    if (!field) return;
    const { selectionStart, selectionEnd } = field;
    if (selectionEnd - selectionStart > MAX_SELECTION_CHARS) return;
    const selected = field.value.slice(selectionStart, selectionEnd);
    if (!selected.trim()) return;

    const store = useComposerDraftStore.getState();
    const current = store.getComposerDraft(props.draftTarget)?.prompt ?? "";
    const excerpt = serializeCodeBlockToMarkdown(selected, null);
    const separator = current ? "\n\n" : "";
    store.setPrompt(
      props.draftTarget,
      `${current}${separator}GitHub Actions job log\n${props.jobUrl}\n\n${excerpt}`,
    );
    toastManager.add({ type: "success", title: m(msg("Added to the composer")) });
  };

  if (!hasOutput) {
    return (
      <p role="status" className="p-2 text-xs text-muted-foreground">
        <T>This job has no output.</T>
      </p>
    );
  }

  return (
    <div className="min-w-0 rounded-md border border-border/70 bg-muted/30">
      <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1">
        <p className="text-xs text-muted-foreground">
          {selectionTooLong ? (
            <T>Select a shorter excerpt to add it to chat.</T>
          ) : (
            <T>Highlight lines to add them to chat.</T>
          )}
        </p>
        <Button
          size="xs"
          variant="ghost"
          disabled={selectionLength === 0 || selectionTooLong}
          onClick={addSelection}
        >
          <T>Add selection to chat</T>
        </Button>
      </div>
      {(props.log.excerpt === "tail" || props.log.excerpt === "download-limit") && (
        <p className="px-2 pb-1 text-xs text-muted-foreground">
          {props.log.excerpt === "tail" ? (
            <T>Showing the end of the log. Open the job on GitHub for the full output.</T>
          ) : (
            <T>
              The download stopped before the end of the log. Open the job on GitHub for the full
              output.
            </T>
          )}
        </p>
      )}
      <textarea
        ref={output}
        aria-label={gt`Job output`}
        readOnly
        spellCheck={false}
        wrap="off"
        rows={12}
        value={props.log.text}
        className="block w-full resize-y overflow-auto rounded-b-md border-t border-border/70 bg-background px-2 py-1.5 font-mono text-xs leading-relaxed focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      />
    </div>
  );
}
