import type { ScratchItem } from "@t3tools/contracts/pipelineKnowledge";
import { parseReferenceUri, scratchTimeRemaining } from "@t3tools/shared/pipelineReferences";
import { Plus, Timer, X } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { pipelineKnowledge } from "~/state/pipelineKnowledge";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import type { KnowledgeViewProps } from "./KnowledgePanel";

export function ScratchTray(props: KnowledgeViewProps & { readonly onSeed: (id: string) => void }) {
  const tray = useEnvironmentQuery(
    pipelineKnowledge.scratch({
      environmentId: props.environmentId,
      input: props.threadId ? { threadId: props.threadId } : {},
    }),
  );
  const capture = useAtomCommand(pipelineKnowledge.capture);
  const promote = useAtomCommand(pipelineKnowledge.promote);
  const remove = useAtomCommand(pipelineKnowledge.removeScratch);
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const m = useMessages();
  const gt = useGT();
  const refresh = useEffectEvent(tray.refresh);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync the visible tray with the clock and backlinks written by sent messages
  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    const poll = window.setInterval(() => refresh(), 15_000);
    return () => {
      window.clearInterval(clock);
      window.clearInterval(poll);
    };
  }, []);

  const keep = async (item: ScratchItem, target: "snippet" | "seed") => {
    setPending(true);
    setFailed(false);
    try {
      const result = await promote({
        environmentId: props.environmentId,
        input: {
          id: item.id,
          payload: { target, ...(props.threadId ? { threadId: props.threadId } : {}) },
        },
      }).finally(() => setPending(false));
      if (result._tag === "Success") {
        tray.refresh();
        const ref = parseReferenceUri(result.value.uri);
        if (ref?.kind === "crystal") props.onSeed(ref.id);
      } else setFailed(true);
    } catch {
      setFailed(true);
    }
  };

  const active = (tray.data ?? []).filter(
    (item) => item.promotedUri || item.isCited || Date.parse(item.expiresAt) > now,
  );
  return (
    <div className="space-y-4">
      {props.canWrite ? (
        <form
          className="space-y-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (pending || !text.trim()) return;
            setPending(true);
            setFailed(false);
            try {
              const result = await capture({
                environmentId: props.environmentId,
                input: {
                  content: text,
                  ...(props.threadId ? { threadId: props.threadId } : {}),
                },
              }).finally(() => setPending(false));
              if (result._tag === "Success") {
                setNow(Date.now());
                setText("");
                tray.refresh();
              } else setFailed(true);
            } catch {
              setFailed(true);
            }
          }}
        >
          <Textarea
            rows={3}
            maxLength={50_000}
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
            aria-label={m(msg("Scratch content"))}
            placeholder={m(msg("Capture text for the next 30 minutes"))}
          />
          <Button type="submit" size="sm" disabled={pending || !text.trim()}>
            <Plus aria-hidden className="size-3.5" />
            <T>Capture</T>
          </Button>
        </form>
      ) : null}
      {tray.error || failed ? (
        <p role="alert" className="text-destructive-foreground text-sm">
          <T>Could not read or update the scratch tray.</T>
        </p>
      ) : null}
      {tray.data && active.length === 0 ? (
        <p className="text-secondary-label text-sm">
          <T>The scratch tray is empty.</T>
        </p>
      ) : null}
      {active.map((item) => {
        const promoted = parseReferenceUri(item.promotedUri);
        const remaining =
          !promoted && !item.isCited ? scratchTimeRemaining(item.expiresAt, now) : null;
        const body =
          item.content === item.label ||
          item.content.startsWith(`${item.label}\n`) ||
          item.content.startsWith(`${item.label}\r\n`)
            ? item.content.slice(item.label.length).replace(/^[\r\n]+/, "")
            : item.content;
        return (
          <article key={item.id} className="space-y-2 rounded-lg border border-border bg-card p-3">
            <header className="flex items-center gap-1.5">
              <h2 className="mr-auto min-w-0 truncate font-medium text-sm">{item.label}</h2>
              {item.isCited ? (
                <Badge variant="info">
                  <T>Cited</T>
                </Badge>
              ) : null}
              {promoted ? (
                <Badge variant="success">
                  <T>Kept</T>
                </Badge>
              ) : null}
              {remaining ? (
                <Badge variant={remaining.status === "expiring_soon" ? "warning" : "secondary"}>
                  <Timer aria-hidden className="size-3" />
                  {gt`${{ minutes: remaining.minutes }}m`}
                </Badge>
              ) : null}
              {props.canWrite ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={pending}
                  aria-label={gt`Remove ${{ label: item.label }}`}
                  onClick={async () => {
                    setPending(true);
                    setFailed(false);
                    try {
                      const result = await remove({
                        environmentId: props.environmentId,
                        input: item.id,
                      }).finally(() => setPending(false));
                      if (result._tag === "Success") tray.refresh();
                      else setFailed(true);
                    } catch {
                      setFailed(true);
                    }
                  }}
                >
                  <X aria-hidden className="size-3.5" />
                </Button>
              ) : null}
            </header>
            {body ? (
              <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm text-secondary-label">
                {body}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  props.insert(item.label, promoted?.kind === "snippet" ? promoted.uri : item.uri)
                }
              >
                <T>Insert @</T>
              </Button>
              {props.canWrite && !promoted ? (
                <>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => void keep(item, "snippet")}
                  >
                    <T>Promote to snippet</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => void keep(item, "seed")}
                  >
                    <T>Promote to seed</T>
                  </Button>
                </>
              ) : null}
              {promoted?.kind === "crystal" ? (
                <Button size="xs" variant="ghost" onClick={() => props.onSeed(promoted.id)}>
                  <T>Open seed</T>
                </Button>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}
