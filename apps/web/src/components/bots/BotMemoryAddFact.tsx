import {
  BOT_MEMORY_FACT_MAX_CHARS,
  type BotId,
  type BotMemoryTier,
  type BotProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const SHARED = "shared";

export function BotMemoryAddFact({
  environmentId,
  bots,
  defaultBotId,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<BotProfile>;
  /** Preselects this bot; without it a new memory is shared with every bot. */
  readonly defaultBotId?: BotId;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [owner, setOwner] = useState<string>(defaultBotId ?? SHARED);
  const [tier, setTier] = useState<BotMemoryTier>("essential");
  const [busy, setBusy] = useState(false);
  const create = useAtomCommand(botPlatformEnvironment.memoryCreate);
  const ownerBot = bots.find((bot) => bot.id === owner);
  const trimmed = text.trim();

  const add = async () => {
    if (trimmed.length === 0 || busy) return;
    setBusy(true);
    const result = await create({
      environmentId,
      input: {
        kind: "profile",
        scope: ownerBot === undefined ? "shared" : "bot",
        tier,
        text: trimmed,
        userLocked: true,
        ...(ownerBot === undefined ? {} : { botId: ownerBot.id }),
      },
    });
    setBusy(false);
    if (result._tag === "Success") setText("");
  };

  return (
    <form
      className="flex flex-col gap-2 px-3 py-3 sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      <Input
        aria-label={gt("New memory")}
        placeholder={gt("Something every chat should know, like “I prefer short answers”")}
        maxLength={BOT_MEMORY_FACT_MAX_CHARS}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Select value={owner} onValueChange={(value) => value !== null && setOwner(value)}>
          <SelectTrigger size="sm" aria-label={gt("Who remembers it")}>
            <SelectValue>
              {() => (ownerBot === undefined ? gt("Shared with all bots") : ownerBot.name)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            <SelectItem value={SHARED}>{gt("Shared with all bots")}</SelectItem>
            {bots.map((bot) => (
              <SelectItem key={bot.id} value={bot.id}>
                {bot.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <ToggleGroup
          aria-label={gt("When it is used")}
          value={[tier]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "essential" || value === "searchable") setTier(value);
          }}
        >
          <Toggle value="essential">
            <T>Always</T>
          </Toggle>
          <Toggle value="searchable">
            <T>When relevant</T>
          </Toggle>
        </ToggleGroup>
        <Button size="sm" type="submit" className="ms-auto" disabled={busy || trimmed.length === 0}>
          <T>Add memory</T>
        </Button>
      </div>
    </form>
  );
}
