import { useAtomValue } from "@effect/atom-react";
import {
  normalizeBotAppAccess,
  type BotAppAccess,
  type BotAppAccessLevel,
  type BotProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

const LEVEL_OPTIONS: ReadonlyArray<{
  readonly value: BotAppAccessLevel;
  readonly label: string;
}> = [
  { value: "work", label: msg("Work") },
  { value: "read", label: msg("Read") },
  { value: "off", label: msg("Off") },
];

export function BotInspectorAppAccess({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const access = normalizeBotAppAccess(bot.appAccess);
  const canUpdateBot = useAtomValue(
    botPlatformEnvironment.botsUpdate.permissionAtom(environmentId),
  );
  const updateBot = useAtomCommand(botPlatformEnvironment.botsUpdate);

  const saveAccess = (next: BotAppAccess) => {
    if (!canUpdateBot) return;
    void updateBot({
      environmentId,
      input: { botId: bot.id, appAccess: normalizeBotAppAccess(next) },
    });
  };

  const summary =
    access.level === "off"
      ? gt("Isolated to bot workspace")
      : access.level === "read"
        ? gt("Read-only across all projects")
        : gt("Full access across all projects");
  const extras =
    access.level === "off"
      ? []
      : [access.browser ? gt("Browser") : null, access.device ? gt("Device") : null].filter(
          (item): item is string => item !== null,
        );

  return (
    <div className="flex flex-col gap-2.5">
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="min-w-0 flex-1 truncate">
          {extras.length === 0 ? summary : `${summary} · ${extras.join(", ")}`}
        </span>
        {expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0" />
        )}
      </button>

      {expanded ? (
        <div className="flex flex-col gap-3 pt-0.5">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1">
              {LEVEL_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  size="xs"
                  variant={access.level === option.value ? "secondary" : "outline"}
                  disabled={!canUpdateBot}
                  onClick={() => saveAccess({ ...access, level: option.value })}
                >
                  {m(option.label)}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {access.level === "off"
                ? gt("Isolated to this bot's own workspace.")
                : access.level === "read"
                  ? gt("Can inspect your T3 Code projects and active threads.")
                  : gt("Can inspect and drive T3 Code threads, tasks, worktrees, and schedules.")}
            </p>
          </div>

          {access.level !== "off" ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-foreground">
                  <T>Browser (preview)</T>
                </span>
                <Switch
                  size="sm"
                  aria-label={gt("Allow browser preview access")}
                  checked={access.browser}
                  disabled={!canUpdateBot}
                  onCheckedChange={(browser) => saveAccess({ ...access, browser })}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-foreground">
                  <T>Device</T>
                </span>
                <Switch
                  size="sm"
                  aria-label={gt("Allow device access")}
                  checked={access.device}
                  disabled={!canUpdateBot}
                  onCheckedChange={(device) => saveAccess({ ...access, device })}
                />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
