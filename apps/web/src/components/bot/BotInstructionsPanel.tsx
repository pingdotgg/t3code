import { useAtomValue } from "@effect/atom-react";
import { parseBotInstructionBullets } from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { PencilIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const INITIAL_VISIBLE_BULLETS = 3;

export function BotInstructionsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return <BotInstructionsPanelContent key={environmentId} environmentId={environmentId} />;
}

function BotInstructionsPanelContent({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const serverConfig = useServerConfigs().get(environmentId);
  const settings = serverConfig?.settings;
  const canManage = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  if (settings === undefined) return null;

  const bullets = parseBotInstructionBullets(settings.botCustomInstructions);
  const bulletCounts = new Map<string, number>();
  const keyedBullets = bullets.map((line) => {
    const seen = (bulletCounts.get(line) ?? 0) + 1;
    bulletCounts.set(line, seen);
    return { key: `${line}#${seen}`, line };
  });
  const visibleBullets = expanded ? keyedBullets : keyedBullets.slice(0, INITIAL_VISIBLE_BULLETS);
  const hiddenCount = keyedBullets.length - visibleBullets.length;

  const openEditor = () => {
    setDraft(settings.botCustomInstructions);
    setEditing(true);
  };

  const saveInstructions = async () => {
    if (!canManage || saving) return;
    if (draft === settings.botCustomInstructions) {
      setEditing(false);
      return;
    }
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { botCustomInstructions: draft } },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setEditing(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save standing instructions`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return (
    <ThreadDetailsSection
      headingId="bot-details-instructions-heading"
      title={gt`Standing instructions`}
      data-bot-instructions-panel
      actions={
        canManage && !editing ? (
          <SharedTooltipTrigger
            label={gt`Edit standing instructions`}
            side="left"
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`Edit standing instructions`}
                onClick={openEditor}
              >
                <PencilIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
              </ThreadDetailsControl>
            }
          />
        ) : null
      }
    >
      <div className="flex flex-col gap-2 px-2.5 pb-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground">
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                settings.botGlobalSupervision ? "bg-success" : "bg-muted-foreground/50",
              )}
            />
            {settings.botGlobalSupervision ? gt`Global supervision` : gt`Mention supervision`}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground">
            {settings.botAutoRemediate ? gt`Auto-remediate on` : gt`Ask before fixing`}
          </span>
        </div>

        {editing ? (
          <div className="flex flex-col gap-2">
            <Textarea
              size="sm"
              rows={3}
              value={draft}
              disabled={saving}
              placeholder={gt`Add standing rules for how Bot coordinates threads and deliveries…`}
              aria-label={gt`Standing instructions`}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={saving}
                onClick={() => setEditing(false)}
              >
                {gt`Cancel`}
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={saving}
                onClick={() => void saveInstructions()}
              >
                {saving ? <Spinner size="xs" /> : null}
                {gt`Save`}
              </Button>
            </div>
          </div>
        ) : bullets.length > 0 ? (
          <div className="flex flex-col gap-1">
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs leading-relaxed text-foreground/85">
              {visibleBullets.map((item) => (
                <li key={item.key} className="flex min-w-0 items-start gap-2">
                  <span
                    aria-hidden
                    className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/60"
                  />
                  <span data-privacy="message" className="min-w-0 flex-1 break-words">
                    {item.line}
                  </span>
                </li>
              ))}
            </ul>
            {hiddenCount > 0 || expanded ? (
              <div className="flex justify-start">
                <Button
                  size="micro"
                  variant="ghost-muted"
                  onClick={() => setExpanded((value) => !value)}
                >
                  {expanded ? gt`Show less` : gt`Show ${{ count: hiddenCount }} more`}
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{gt`No custom instructions yet.`}</span>
            {canManage ? (
              <Button size="micro" variant="ghost-muted" onClick={openEditor}>
                {gt({ context: "verb, add standing instructions" })`Add`}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
