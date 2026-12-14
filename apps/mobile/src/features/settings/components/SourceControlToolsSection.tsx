import { useAtomValue } from "@effect/atom-react";
import { toolSubscriptionsFor } from "@t3tools/client-runtime/meituanSettings";
import { sourceControlToolStatus } from "@t3tools/client-runtime/state/source-control";
import type { MaintainableTool } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useEnvironmentQuery } from "../../../state/query";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

export function SourceControlToolsSection({
  environment,
  only,
  inline = false,
}: {
  readonly environment: SettingsTarget;
  readonly inline?: boolean;
  readonly only?: MaintainableTool["id"] | readonly MaintainableTool["id"][];
}) {
  const t = useUiTranslation();
  const environmentId = environment.environmentId;
  const onlyIds: readonly MaintainableTool["id"][] =
    only === undefined ? ["git", "github"] : typeof only === "string" ? [only] : only;
  const streams = toolSubscriptionsFor(environment.serverConfig.environment.capabilities, onlyIds);
  const tools = useEnvironmentQuery(
    streams.sourceControl ? sourceControlEnvironment.tools({ environmentId, input: {} }) : null,
  );
  const meituanTools = useEnvironmentQuery(
    streams.meituan ? sourceControlEnvironment.meituanTools({ environmentId, input: {} }) : null,
  );
  const availableTools = [...(tools.data?.tools ?? []), ...(meituanTools.data?.tools ?? [])];
  const discovery = useEnvironmentQuery(
    streams.sourceControl ? sourceControlEnvironment.discovery({ environmentId, input: {} }) : null,
  );
  const start = useAtomCommand(sourceControlEnvironment.startTool, { reportFailure: false });
  const refresh = useAtomCommand(sourceControlEnvironment.refreshTools);
  const canRefresh = useAtomValue(
    sourceControlEnvironment.refreshTools.permissionAtom(environmentId),
  );
  const canMaintain = useAtomValue(
    sourceControlEnvironment.startTool.permissionAtom(environmentId),
  );
  const [pending, setPending] = useState(false);
  const busy =
    pending ||
    availableTools.some((tool) => tool.phase === "running" || tool.phase === "verifying");
  const completedTools =
    tools.data?.tools
      .filter((tool) => ["succeeded", "unchanged", "failed"].includes(tool.phase))
      .map((tool) => `${tool.id}:${tool.phase}:${tool.version}`)
      .join(",") ?? "";
  const refreshDiscovery = discovery.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- installer events invalidate the server's separate tool and authentication discovery query
  useEffect(() => {
    if (completedTools) refreshDiscovery();
  }, [completedTools, refreshDiscovery]);

  const install = async (tool: MaintainableTool) => {
    if (!tool.command || pending) return;
    setPending(true);
    const result = await start({
      environmentId,
      input: {
        id: tool.id,
        expectedCommand: tool.command,
        expectedVersion: tool.version,
        expectedPath: tool.executablePath,
      },
    });
    setPending(false);
    if (result._tag !== "Success") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        t("Installation failed."),
        t(error instanceof Error ? error.message : "Installation failed."),
      );
    }
  };
  const confirm = (tool: MaintainableTool) => {
    const command = tool.manualCommand ?? tool.command;
    Dialog.alert(
      t(
        tool.command
          ? tool.version
            ? "Update {name}"
            : "Install {name}"
          : "Manage {name} on the server",
        { name: tool.label },
      ),
      [
        t("Target environment: {name}", { name: environment.label }),
        `${t("Current version")}: ${tool.version ?? t(tool.status === "missing" ? "Not installed" : "Unknown")}`,
        `${t("Executable path")}: ${tool.executablePath ?? t(tool.status === "missing" ? "Not installed" : "Unknown")}`,
        tool.reason ? t(tool.reason) : null,
        command,
      ]
        .filter(Boolean)
        .join("\n\n"),
      [
        { text: t("Cancel"), style: "cancel" },
        ...(command
          ? [
              {
                text: t("Copy command"),
                onPress: () =>
                  void Clipboard.setStringAsync(command).catch(() =>
                    Dialog.alert(t("Could not copy command.")),
                  ),
              },
            ]
          : []),
        ...(tool.command && canMaintain
          ? [{ text: t(tool.version ? "Update" : "Install"), onPress: () => void install(tool) }]
          : []),
      ],
    );
  };
  if (!streams.sourceControl && !streams.meituan) return null;
  const rows = (
    <>
      {availableTools
        .filter((tool) => onlyIds.includes(tool.id))
        .map((tool) => (
          <SettingsRow
            key={tool.id}
            icon={
              tool.command === null
                ? "wrench.and.screwdriver"
                : tool.version
                  ? "arrow.up.circle"
                  : "arrow.down.circle"
            }
            label={tool.id === "mcm" ? t("Delivery CLI (optional)") + " · mcm" : tool.label}
            value={[
              tool.id === "ones2" ? "ones2" : null,
              tool.version,
              sourceControlToolStatus(tool, t),
            ]
              .filter(Boolean)
              .join(" · ")}
            valuePosition="below"
            disabled={busy || (tool.command !== null && !canMaintain)}
            onPress={() => confirm(tool)}
          />
        ))}
      <SettingsRow
        icon="arrow.clockwise"
        label={t("Rescan server environment")}
        value={
          tools.error ??
          meituanTools.error ??
          (tools.data?.retrying || meituanTools.data?.retrying
            ? t("Tool status unavailable. Retrying…")
            : undefined)
        }
        valuePosition="below"
        disabled={
          busy ||
          (tools.isPending && tools.data === null) ||
          (meituanTools.isPending && meituanTools.data === null)
        }
        onPress={() => {
          if (canRefresh) void refresh({ environmentId, input: {} });
          else {
            tools.refresh();
            meituanTools.refresh();
          }
          discovery.refresh();
        }}
      />
    </>
  );
  return inline ? (
    rows
  ) : (
    <SettingsSection title={`${t("Source control tools")} · ${environment.label}`}>
      {rows}
    </SettingsSection>
  );
}
