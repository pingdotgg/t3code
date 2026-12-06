import { useAtomValue } from "@effect/atom-react";
import {
  normalizeBotAppAccess,
  type BotAppAccess,
  type BotAppAccessLevel,
  type BotProfile,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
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
  const access = normalizeBotAppAccess(bot.appAccess);
  const canUpdateBot = useAtomValue(
    botPlatformEnvironment.botsUpdate.permissionAtom(environmentId),
  );
  const canBindProjects = useAtomValue(
    botPlatformEnvironment.projectBindingsSet.permissionAtom(environmentId),
  );
  const updateBot = useAtomCommand(botPlatformEnvironment.botsUpdate);
  const setBindings = useAtomCommand(botPlatformEnvironment.projectBindingsSet);
  const bindings = useEnvironmentQuery(
    botPlatformEnvironment.projectBindingsList({ environmentId, input: { botId: bot.id } }),
  ).data;
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.id.startsWith("project:bot:"),
  );
  const boundIds = new Set(bindings?.bindings.map((binding) => binding.projectId) ?? []);

  const saveAccess = (next: BotAppAccess) => {
    if (!canUpdateBot) return;
    void updateBot({
      environmentId,
      input: { botId: bot.id, appAccess: normalizeBotAppAccess(next) },
    });
  };

  const toggleProject = (projectId: ProjectId, checked: boolean) => {
    if (!canBindProjects) return;
    const next = new Set(boundIds);
    if (checked) next.add(projectId);
    else next.delete(projectId);
    void setBindings({
      environmentId,
      input: { botId: bot.id, projectIds: [...next] },
    });
  };

  return (
    <div className="flex flex-col gap-3">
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

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          <T>Focus projects</T>
        </span>
        <p className="text-xs text-muted-foreground">
          {gt("All projects on this machine are visible. Pin projects to prioritize them.")}
        </p>
        {projects.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt("No projects on this environment yet.")}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {projects.map((project) => (
              <li key={project.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                  {project.title}
                </span>
                <Switch
                  size="sm"
                  aria-label={gt("Bind {project}", { project: project.title })}
                  checked={boundIds.has(project.id)}
                  disabled={!canBindProjects}
                  onCheckedChange={(checked) => toggleProject(project.id, checked)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
