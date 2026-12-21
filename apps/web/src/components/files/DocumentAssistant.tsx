import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import type { DocumentHandle, Suggestion } from "virtual:document-editor";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { askDocument, documentEndpoint, type DocumentMessage } from "./documentAssistantClient";
import { FileSurfaceAction } from "./fileSurfaceChrome";

type Request = { controller: AbortController; suggestion: Suggestion | null };

export function DocumentAssistant({
  open,
  editor,
  selected,
  ownerKey,
  environmentId,
}: {
  open: boolean;
  editor: RefObject<DocumentHandle | null>;
  selected: boolean;
  ownerKey: string;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [url, setUrl] = useState("");
  const [model, setModel] = useState("");
  const [context, setContext] = useState("");
  const [prompt, setPrompt] = useState("");
  const [messages, setMessages] = useState<(DocumentMessage & { id: string })[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [proposal, setProposal] = useState("");
  const nextId = useRef(0);
  const request = useRef<Request | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const speech = useTextFieldSpeech({
    environmentId,
    ownerKey: ownerKey + "-prompt",
    text: prompt,
    disabled: !open || busy || Boolean(proposal),
    textareaRef: field,
    onTextChange: setPrompt,
  });
  const stop = useStableCallback(() => {
    request.current?.controller.abort();
    request.current?.suggestion?.cancel();
    request.current = null;
    setBusy(false);
    setProposal("");
  });
  const active = busy || Boolean(proposal);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape also cancels when focus is inside the embedded editor
  useEffect(() => {
    if (!active) return;
    if (!open) {
      stop();
      return;
    }
    const owner = field.current?.ownerDocument;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      stop();
    };
    owner?.addEventListener("keydown", escape, true);
    return () => owner?.removeEventListener("keydown", escape, true);
  }, [active, open, stop]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard late answers and release the editor's tracked selection when its document closes
  useEffect(
    () => () => {
      request.current?.controller.abort();
      request.current?.suggestion?.cancel();
    },
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the newest exchange visible in the scrollable chat history
  useEffect(() => {
    const list = history.current;
    if (list && open && messages.length) list.scrollTop = list.scrollHeight;
  }, [open, messages]);
  const endpoint = documentEndpoint(url);
  const ready = endpoint !== null && model.trim() && prompt.trim() && !speech.blocksSubmission;
  const send = (rewrite: boolean) => {
    const handle = editor.current;
    if (!handle || !ready || !endpoint || request.current) return;
    const selection = handle.selection();
    const suggestion = rewrite ? handle.rewrite() : null;
    if (rewrite && !suggestion) return;
    const controller = new AbortController();
    request.current = { controller, suggestion };
    setBusy(true);
    setFailed(false);
    void askDocument({
      endpoint,
      model: model.trim(),
      context,
      instruction: prompt,
      document: handle.read(),
      selection,
      rewrite,
      history: messages.map(({ role, content }) => ({ role, content })),
      signal: controller.signal,
    })
      .then((answer) => {
        if (controller.signal.aborted) return;
        if (suggestion) {
          suggestion.update(answer, "");
          setProposal(answer);
        } else {
          request.current = null;
          setMessages(
            [
              ...messages,
              { id: String(++nextId.current), role: "user" as const, content: prompt },
              { id: String(++nextId.current), role: "assistant" as const, content: answer },
            ].slice(-12),
          );
          setPrompt("");
        }
        setBusy(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        stop();
        setFailed(true);
      });
  };
  if (!open) return null;
  return (
    <div className="flex max-h-[50%] shrink-0 flex-col gap-2 overflow-auto border-t border-border/60 bg-background p-3 text-xs">
      <div className="flex items-center gap-2">
        <span className="font-medium">{gt`Document chat`}</span>
        <span className="flex-1 text-muted-foreground">{gt`This document and added context`}</span>
        <FileSurfaceAction label={gt`Clear chat`} disabled={active} onPress={() => setMessages([])}>
          <RotateCcwIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      <div className="grid grid-cols-[2fr_1fr] gap-2">
        <Input
          size="compact"
          type="url"
          disabled={active}
          aria-label={gt`Chat completions URL`}
          placeholder="http://localhost:1234/v1/chat/completions"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setMessages([]);
          }}
        />
        <Input
          size="compact"
          disabled={active}
          aria-label={gt`Model`}
          placeholder={gt`Model`}
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            setMessages([]);
          }}
        />
      </div>
      <details>
        <summary className="cursor-pointer text-muted-foreground">{gt`Additional context`}</summary>
        <Textarea
          size="sm"
          rows={2}
          aria-label={gt`Additional context`}
          disabled={active}
          value={context}
          onChange={(e) => {
            setContext(e.target.value);
            setMessages([]);
          }}
        />
      </details>
      {messages.length ? (
        <div ref={history} className="min-h-16 space-y-2 overflow-auto wrap-anywhere">
          {messages.map((message) => (
            <p
              key={message.id}
              className={
                message.role === "user"
                  ? "text-muted-foreground"
                  : "whitespace-pre-wrap wrap-anywhere"
              }
            >
              {message.content}
            </p>
          ))}
        </div>
      ) : null}
      {failed ? (
        <p
          role="alert"
          className="text-destructive"
        >{gt`Could not reach the model or read its response.`}</p>
      ) : null}
      <Textarea
        size="sm"
        ref={field}
        rows={2}
        disabled={active}
        aria-label={gt`Document chat`}
        value={prompt}
        placeholder={
          selected ? gt`Ask about or rewrite the selection` : gt`Ask about this document`
        }
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send(false);
          }
        }}
      />
      <div className="flex items-center justify-end gap-1">
        {busy ? (
          <Button size="xs" variant="outline" onClick={stop}>{gt`Cancel`}</Button>
        ) : proposal ? (
          <>
            <Button size="xs" variant="outline" onClick={stop}>{gt`Reject`}</Button>
            <Button
              size="xs"
              onClick={() => {
                request.current?.suggestion?.finish(proposal);
                request.current = null;
                setProposal("");
                setPrompt("");
              }}
            >{gt`Accept`}</Button>
          </>
        ) : (
          <>
            <TextFieldSpeechControls speech={speech} />
            {selected ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!ready}
                onClick={() => send(true)}
              >{gt`Rewrite`}</Button>
            ) : null}
            <Button size="xs" disabled={!ready} onClick={() => send(false)}>{gt`Ask`}</Button>
          </>
        )}
      </div>
    </div>
  );
}
