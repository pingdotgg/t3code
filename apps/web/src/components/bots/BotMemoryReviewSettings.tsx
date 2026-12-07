import { useAtomValue } from "@effect/atom-react";
import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { BotModelSelect } from "./BotModelSelect";

export function BotMemoryReviewSettings({
  environmentId,
  bots,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<BotProfile>;
}) {
  const [chosenBotId, setChosenBotId] = useState<string | null>(null);
  const bot = bots.find((candidate) => candidate.id === chosenBotId) ?? bots[0];
  const settings = useEnvironmentQuery(
    bot === undefined
      ? null
      : botPlatformEnvironment.memoryGetReviewSettings({
          environmentId,
          input: { botId: bot.id },
        }),
  );
  const canWrite = useAtomValue(
    botPlatformEnvironment.memorySetReviewSettings.permissionAtom(environmentId),
  );
  const setSettings = useAtomCommand(botPlatformEnvironment.memorySetReviewSettings);
  if (bot === undefined) return null;
  const current = settings.data;

  return (
    <SettingsSection
      title={"After-chat review"}
      headerAction={
        bots.length > 1 ? (
          <Select value={bot.id} onValueChange={(value) => setChosenBotId(value)}>
            <SelectTrigger size="sm" aria-label={"Bot to review"}>
              <SelectValue>{() => bot.name}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {bots.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    >
      <SettingsRow
        title={"Review chats for memories"}
        description={`After a chat goes quiet, a small model reads it and saves what ${bot.name} should remember.`}
        control={
          <Switch
            aria-label={"Review chats for memories"}
            checked={current?.enabled ?? false}
            disabled={!canWrite || current === null}
            onCheckedChange={(enabled) =>
              void setSettings({ environmentId, input: { botId: bot.id, enabled } })
            }
          />
        }
      />
      <SettingsRow
        title={"Review model"}
        description={"The cheapest Claude Code or Antigravity model that does the job well."}
        control={
          <BotModelSelect
            environmentId={environmentId}
            value={current?.modelSelection ?? null}
            onChange={(modelSelection) =>
              void setSettings({ environmentId, input: { botId: bot.id, modelSelection } })
            }
            defaultLabel={"Default (Claude Haiku)"}
            ariaLabel={"Review model"}
          />
        }
      />
    </SettingsSection>
  );
}
