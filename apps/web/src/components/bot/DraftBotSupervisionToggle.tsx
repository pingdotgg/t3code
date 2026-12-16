import { useAtomValue } from "@effect/atom-react";
import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId } from "react";

import type { DraftId } from "../../composerDraftStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { ComposerControl } from "../chat/ComposerControl";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { BotPetIcon } from "./BotPetIcon";

/**
 * Per-draft Bot supervision switch in the composer's bottom context strip. Absent state inherits
 * the environment's `botGlobalSupervision`; a click stores an explicit override, and switching
 * back to the environment default clears it again.
 */
export function DraftBotSupervisionToggle({
  draftId,
  environmentId,
  disabled = false,
}: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const switchId = useId();
  const settings = useServerConfigs().get(environmentId)?.settings;
  const canUpdateBotSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const draftBotSupervision = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId)?.botSupervision : undefined,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);

  if (settings?.botEnabled !== true) return null;

  const supervised = draftBotSupervision ?? settings.botGlobalSupervision;
  const botName = effectiveBotName(settings.botName);
  const label = gt`${{ name: botName }} supervision`;
  const tooltipLabel = supervised
    ? gt`${{ name: botName }} will supervise this thread`
    : gt`${{ name: botName }} will not supervise this thread`;
  const isDisabled = !canUpdateBotSettings || disabled;

  return (
    <SharedTooltipTrigger
      label={tooltipLabel}
      render={
        <ComposerControl
          size="xs"
          render={<label htmlFor={switchId} />}
          data-composer-context-control
          data-disabled={isDisabled ? "" : undefined}
          className={cn(
            "min-w-0 shrink-0 transition-colors duration-150",
            supervised && "text-foreground dark:text-foreground",
          )}
        />
      }
    >
      <BotPetIcon icon={settings.botIcon} iconClassName="size-3" />
      <ComposerContextLabel>{label}</ComposerContextLabel>
      <Switch
        id={switchId}
        size="sm"
        checked={supervised}
        disabled={isDisabled}
        aria-label={label}
        data-testid="draft-bot-supervision-toggle"
        onPointerDown={(event) => event.preventDefault()}
        onCheckedChange={(checked) => {
          const next = Boolean(checked);
          setDraftThreadContext(draftId, {
            botSupervision: next === settings.botGlobalSupervision ? null : next,
          });
        }}
      />
    </SharedTooltipTrigger>
  );
}
