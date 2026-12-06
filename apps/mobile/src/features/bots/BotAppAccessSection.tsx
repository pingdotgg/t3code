import {
  normalizeBotAppAccess,
  type BotAppAccess,
  type BotAppAccessLevel,
  type BotProfile,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

const COMMAND_OPTIONS = { reportFailure: false } as const;

const LEVEL_OPTIONS: ReadonlyArray<{
  readonly value: BotAppAccessLevel;
  readonly label: string;
}> = [
  { value: "work", label: msg("Work") },
  { value: "read", label: msg("Read") },
  { value: "off", label: msg("Off") },
];

export function BotAppAccessSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, bot } = props;
  const access = normalizeBotAppAccess(bot.appAccess);
  const updateBot = useAtomCommand(botPlatformEnvironment.botsUpdate, COMMAND_OPTIONS);
  const setBindings = useAtomCommand(botPlatformEnvironment.projectBindingsSet, COMMAND_OPTIONS);
  const bindings = useEnvironmentQuery(
    botPlatformEnvironment.projectBindingsList({ environmentId, input: { botId: bot.id } }),
  ).data;
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.id.startsWith("project:bot:"),
  );
  const boundIds = new Set(bindings?.bindings.map((binding) => binding.projectId) ?? []);

  const saveAccess = (next: BotAppAccess) => {
    void updateBot({
      environmentId,
      input: { botId: bot.id, appAccess: normalizeBotAppAccess(next) },
    });
  };

  const toggleProject = (projectId: ProjectId, checked: boolean) => {
    const next = new Set(boundIds);
    if (checked) next.add(projectId);
    else next.delete(projectId);
    void setBindings({
      environmentId,
      input: { botId: bot.id, projectIds: [...next] },
    });
  };

  return (
    <View className="gap-3">
      <View className="flex-row gap-2">
        {LEVEL_OPTIONS.map((option) => (
          <View key={option.value} className="flex-1">
            <Button
              label={m(option.label)}
              tone={access.level === option.value ? "primary" : "secondary"}
              size="compact"
              onPress={() => saveAccess({ ...access, level: option.value })}
            />
          </View>
        ))}
      </View>
      <Text className="px-1 text-xs text-foreground-muted">
        {access.level === "off"
          ? gt("Isolated to this bot's own workspace.")
          : access.level === "read"
            ? gt("Can inspect your T3 Code projects and active threads.")
            : gt("Can inspect and drive T3 Code threads, tasks, worktrees, and schedules.")}
      </Text>
      {access.level !== "off" ? (
        <SettingsSection>
          <ListToggleRow
            label={gt("Browser (preview)")}
            value={access.browser}
            onValueChange={(browser) => saveAccess({ ...access, browser })}
          />
          <View className="border-t border-border-subtle">
            <ListToggleRow
              label={gt("Device")}
              value={access.device}
              onValueChange={(device) => saveAccess({ ...access, device })}
            />
          </View>
        </SettingsSection>
      ) : null}
      {projects.length === 0 ? (
        <Text className="px-1 text-xs text-foreground-muted">
          {gt("No projects on this environment yet.")}
        </Text>
      ) : (
        <SettingsSection>
          {projects.map((project, index) => (
            <View
              key={project.id}
              className={index > 0 ? "border-t border-border-subtle" : undefined}
            >
              <ListToggleRow
                label={project.title}
                value={boundIds.has(project.id)}
                onValueChange={(checked) => toggleProject(project.id, checked)}
              />
            </View>
          ))}
        </SettingsSection>
      )}
    </View>
  );
}
