import {
  genUiChecklistStateKey,
  genUiSelectionMarkdown,
  type GenUiChecklistBlock,
  type GenUiDocument,
  type GenUiResultBlock,
} from "@t3tools/shared/genui";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { CircleCheck, CircleX, Info } from "lucide-react";
import { use, useId, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { Button } from "../ui/button";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";

const StoredSelectionIds = Schema.Array(Schema.String);
const NO_STORED_SELECTION: ReadonlyArray<string> = [];

function CopyText({ label, text }: { label: string; text: string }) {
  const gt = useGT();
  const [feedback, setFeedback] = useState<{ text: string; status: string }>();

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback({ text, status: gt("Copied") });
    } catch {
      setFeedback({ text, status: gt("Could not copy") });
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm-multiline"
        variant="outline"
        className="max-w-full break-words text-left"
        onClick={() => void copy()}
      >
        {label}
      </Button>
      <span role="status" className="text-xs text-muted-foreground">
        {feedback?.text === text ? feedback.status : ""}
      </span>
    </div>
  );
}

type SendStatus = "ready" | "sending" | "sent" | "failed";

type ChecklistProps = {
  block: GenUiChecklistBlock;
  onSend: ((text: string) => Promise<void>) | undefined;
};

function LocalChecklist(props: ChecklistProps) {
  const [ids, setIds] = useState(NO_STORED_SELECTION);
  return <Checklist {...props} ids={ids} setIds={setIds} />;
}

function PersistentChecklist({ stateKey, ...props }: ChecklistProps & { stateKey: string }) {
  const [ids, setIds] = useLocalStorage(stateKey, NO_STORED_SELECTION, StoredSelectionIds);
  return <Checklist {...props} ids={ids} setIds={setIds} />;
}

function Checklist({
  block,
  onSend,
  ids,
  setIds,
}: ChecklistProps & {
  ids: ReadonlyArray<string>;
  setIds: (ids: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const name = useId();
  const validIds = new Set(block.options.map((option) => option.id));
  const selected = new Set(ids.filter((id) => validIds.has(id)));
  const [sendStatus, setSendStatus] = useState<SendStatus>("ready");
  const [sendError, setSendError] = useState<string | null>(null);
  const single = block.multiple === false;
  const ordered = block.ordered === true;
  const sending = sendStatus === "sending";

  function toggle(optionId: string, checked: boolean) {
    if (sending) return;
    const next = new Set<string>(single ? [] : selected);
    if (checked) next.add(optionId);
    else next.delete(optionId);
    setIds([...next]);
    setSendStatus("ready");
    setSendError(null);
  }

  const canSend = onSend !== undefined && selected.size > 0 && !sending && sendStatus !== "sent";

  async function send() {
    if (!onSend || !canSend) return;
    setSendStatus("sending");
    setSendError(null);
    try {
      await onSend(genUiSelectionMarkdown(block, selected));
      setSendStatus("sent");
    } catch (error) {
      setSendStatus("failed");
      setSendError(
        error instanceof Error && error.message !== ""
          ? error.message
          : gt("Could not send the selection."),
      );
    }
  }

  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-2 font-medium">{block.title ?? gt("Choose options")}</legend>
      {ordered && (
        <p role="status" className="text-xs text-muted-foreground tabular-nums">
          {gt("{done} of {total} done", { done: selected.size, total: block.options.length })}
        </p>
      )}
      {block.options.map((option, stepIndex) => (
        <label
          key={option.id}
          className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md p-2 hover:bg-muted has-checked:bg-muted"
        >
          {ordered && (
            <span
              aria-hidden
              className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs tabular-nums"
            >
              {stepIndex + 1}
            </span>
          )}
          <input
            type={single ? "radio" : "checkbox"}
            name={name}
            checked={selected.has(option.id)}
            disabled={sending}
            aria-posinset={ordered ? stepIndex + 1 : undefined}
            aria-setsize={ordered ? block.options.length : undefined}
            className="mt-0.5 size-4 shrink-0 accent-primary"
            onChange={(event) => {
              toggle(option.id, event.currentTarget.checked);
            }}
          />
          <span className="min-w-0 break-words">
            <span className="block">{option.label}</span>
            {option.description && (
              <span className="block text-xs text-muted-foreground">{option.description}</span>
            )}
          </span>
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <CopyText label={gt("Copy checklist")} text={genUiSelectionMarkdown(block, selected)} />
        {onSend !== undefined && (
          <Button
            type="button"
            size="sm-multiline"
            variant="outline"
            disabled={!canSend}
            onClick={() => void send()}
          >
            {sendStatus === "sending"
              ? gt("Sending…")
              : sendStatus === "failed"
                ? gt("Retry send")
                : gt("Send selection")}
          </Button>
        )}
      </div>
      {sendStatus === "sent" && (
        <p role="status" className="text-xs text-muted-foreground">
          {gt("Sent to the thread.")}
        </p>
      )}
      {sendStatus === "failed" && (
        <p role="alert" className="text-xs text-destructive">
          {sendError}
        </p>
      )}
    </fieldset>
  );
}

function ResultPanel({ block }: { block: GenUiResultBlock }) {
  const gt = useGT();
  const Icon =
    block.status === "success" ? CircleCheck : block.status === "failure" ? CircleX : Info;
  const statusLabel =
    block.status === "success"
      ? gt("Success")
      : block.status === "failure"
        ? gt("Failed")
        : gt("Note");
  return (
    <section
      aria-label={`${statusLabel}: ${block.title}`}
      className="grid gap-2 rounded-md border border-border/70 bg-muted/20 p-3"
    >
      <div className="flex items-center gap-2">
        <Icon aria-hidden className="size-4 shrink-0" />
        <div className="font-medium">{block.title}</div>
      </div>
      {block.summary && <p className="text-sm break-words">{block.summary}</p>}
      {block.details && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">{gt("Details")}</summary>
          <p className="mt-1 break-words whitespace-pre-wrap">{block.details}</p>
        </details>
      )}
    </section>
  );
}

export function GenUiReply({
  document,
  code,
  storageScope,
}: {
  document: GenUiDocument;
  code: string;
  storageScope?: string | undefined;
}) {
  const rowCtx: TimelineRowSharedState | null = use(TimelineRowCtx);
  const onSend = rowCtx?.onSendAppMessage;
  return (
    <div className="my-3 grid gap-4 rounded-lg border border-border bg-card p-3 text-sm text-card-foreground sm:p-4">
      {document.blocks.map((block, index) => {
        const blockKey = JSON.stringify([block.type, block.title, index]);
        switch (block.type) {
          case "checklist":
            return storageScope ? (
              <PersistentChecklist
                key={blockKey}
                block={block}
                stateKey={genUiChecklistStateKey(storageScope, code, index)}
                onSend={onSend}
              />
            ) : (
              <LocalChecklist key={blockKey} block={block} onSend={onSend} />
            );
          case "progress":
            return (
              <div key={blockKey} className="grid gap-3">
                {block.title && <div className="font-medium">{block.title}</div>}
                {block.items.map((item, itemIndex) => (
                  <div key={JSON.stringify([item.label, itemIndex])} className="grid gap-1">
                    <div className="flex justify-between gap-3">
                      <span className="min-w-0 break-words">{item.label}</span>
                      <span className="tabular-nums">{item.value}%</span>
                    </div>
                    <progress
                      aria-label={item.label}
                      max={100}
                      value={item.value}
                      className="h-2 w-full accent-primary"
                    />
                    {item.hint && (
                      <span className="text-xs text-muted-foreground">{item.hint}</span>
                    )}
                  </div>
                ))}
              </div>
            );
          case "actions":
            return (
              <div key={blockKey} className="grid gap-2">
                {block.title && <div className="font-medium">{block.title}</div>}
                <div className="flex flex-wrap gap-2">
                  {block.buttons.map((button) => (
                    <CopyText key={button.id} label={button.label} text={button.text} />
                  ))}
                </div>
              </div>
            );
          case "result":
            return <ResultPanel key={blockKey} block={block} />;
        }
      })}
    </div>
  );
}
