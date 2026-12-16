import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { buildBotIssuePrompt, queueBotHandoff } from "../../lib/botHandoff";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

/**
 * Hands an external issue to the Bot without spending model tokens on the click: the instruction
 * only fills the composer, and the reader still sends it from the Bot thread.
 */
export function BotIssueHandoffActions({
  environmentId,
  provider,
  issueId,
  url,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: string;
  readonly issueId: string;
  readonly url: string;
  readonly title?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const settings = useEnvironmentSettings(environmentId, (current) => current);
  if (settings.botEnabled !== true) return null;
  const botName = effectiveBotName(settings.botName);

  const handOff = (intent: "research" | "implement") => {
    const prompt = buildBotIssuePrompt({ title, provider, issueId, url, intent }, m);
    // The Bot page drains this into the thread it actually ends up using, so a stale configured
    // thread cannot swallow the prompt.
    queueBotHandoff(environmentId, prompt);
    toastManager.add({
      type: "info",
      title: gt`Prompt ready for ${{ name: botName }}`,
      description: gt`Review it in the ${{ name: botName }} thread before sending.`,
    });
    void navigate({ to: "/bot", search: { env: environmentId, view: "router" } });
  };

  return (
    <Menu>
      <MenuTrigger
        render={<Button size="xs" variant="ghost" aria-label={gt`Hand to ${{ name: botName }}`} />}
      >
        <BotIcon aria-hidden strokeWidth={1.5} />
        {gt`Hand to ${{ name: botName }}`}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => handOff("research")}>
          {gt`Ask ${{ name: botName }} to research`}
        </MenuItem>
        <MenuItem onClick={() => handOff("implement")}>
          {gt`Ask ${{ name: botName }} to implement`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
