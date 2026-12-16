import {
  AuthOrchestrationOperateScope,
  type MessageId,
  type ScopedThreadRef,
  type ThreadPurpose,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PencilIcon, PinIcon, PinOffIcon, TargetIcon } from "lucide-react";
import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function ThreadPurposeCard({
  card,
  threadRef,
  onJump,
}: {
  card: ThreadPurpose;
  threadRef: ScopedThreadRef;
  onJump: (id: MessageId) => void;
}) {
  const gt = useGT();
  const canEdit = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const update = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const [draft, setDraft] = useState<{ text: string; scope: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const summary = card.pinned ?? card.summary;
  const scope =
    draft?.scope
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean) ?? [];
  const valid =
    draft?.text.trim() && scope.length <= 5 && scope.every((item) => item.length <= 100);
  async function save(value: ThreadPurpose["pinned"]) {
    setSaving(true);
    const result = await update({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, purpose: { type: "pin", value } },
    });
    setSaving(false);
    if (result._tag === "Success") setDraft(null);
  }
  const pausedId = card.paused?.messageId;
  const pinLabel = card.pinned ? gt`Unpin purpose` : gt`Pin purpose`;
  return (
    <section
      data-thread-purpose
      className="dropdown-glass mt-3 divide-y divide-border overflow-hidden rounded-2xl text-sm leading-5 wrap-anywhere"
    >
      <div className="p-3">
        <div className="flex min-h-6 items-center gap-1">
          <h3 className="mr-auto text-xs font-medium text-muted-foreground">
            <T>Thread purpose</T>
          </h3>
          {canEdit && !draft ? (
            <>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Edit purpose`}
                title={gt`Edit purpose`}
                disabled={saving}
                onClick={() => setDraft({ text: summary.text, scope: summary.scope.join("\n") })}
              >
                <PencilIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={pinLabel}
                title={pinLabel}
                aria-pressed={!!card.pinned}
                disabled={saving}
                onClick={() => void save(card.pinned ? null : summary)}
              >
                {card.pinned ? <PinOffIcon /> : <PinIcon />}
              </Button>
            </>
          ) : null}
        </div>
        {draft && canEdit ? (
          <form
            className="mt-2 grid gap-2"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setDraft(null);
              }
            }}
            onSubmit={(e) => {
              e.preventDefault();
              if (valid && !saving) void save({ text: draft.text.trim(), scope });
            }}
          >
            <Textarea
              aria-label={gt`Thread purpose`}
              size="sm"
              rows={4}
              maxLength={240}
              disabled={saving}
              value={draft.text}
              onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            />
            <label className="text-xs text-muted-foreground">
              <T>Scope (up to 5 lines, 100 characters each)</T>
              <Textarea
                size="sm"
                rows={4}
                disabled={saving}
                value={draft.scope}
                onChange={(e) => setDraft({ ...draft, scope: e.target.value })}
              />
            </label>
            <div className="flex flex-wrap justify-end gap-1">
              <Button
                size="xs"
                variant="ghost"
                type="button"
                disabled={saving}
                onClick={() => setDraft(null)}
              >
                <T>Cancel</T>
              </Button>
              <Button size="xs" type="submit" disabled={saving || !valid}>
                <T>Save and pin</T>
              </Button>
            </div>
          </form>
        ) : (
          <>
            <p className="mt-1">{summary.text}</p>
            {summary.scope.length ? (
              <ul className="mt-2 list-disc space-y-1 ps-4 text-foreground/80 marker:text-muted-foreground">
                {Array.from(new Set(summary.scope)).map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </div>
      <div className="p-3">
        <h4 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <TargetIcon className="size-3.5" />
          <T>Current focus</T>
        </h4>
        <p className="mt-1 min-h-10">{card.focus.text}</p>
      </div>
      {card.paused ? (
        <div className="p-3">
          <h4 className="text-xs font-medium text-muted-foreground">
            <T>Paused</T>
          </h4>
          <p className="my-1">{card.paused.text}</p>
          {pausedId ? (
            <Button variant="ghost" size="xs" onClick={() => onJump(pausedId)}>
              <T>View earlier message</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
