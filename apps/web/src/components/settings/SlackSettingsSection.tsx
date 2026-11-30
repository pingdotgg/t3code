import type { EnvironmentId, SlackConnectionStatus } from "@t3tools/contracts";
import { SLACK_DEFAULT_COMMAND } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { slackEnvironment } from "../../state/slack";
import { useAtomCommand } from "../../state/use-atom-command";
import { SlackNotConnectedSentence } from "../slack/SlackNotConnectedSentence";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type StatusView =
  | { readonly kind: "checking" }
  | { readonly kind: "failed" }
  | { readonly kind: "status"; readonly status: SlackConnectionStatus };

export function SlackSettingsSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(slackEnvironment.activity({ environmentId, input: {} }));
  const refreshStatus = useAtomCommand(slackEnvironment.refreshStatus);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<{
    readonly status: SlackConnectionStatus;
    readonly from: SlackConnectionStatus | null;
  } | null>(null);

  const streamed = query.data?.status ?? null;
  const shown = checked !== null && checked.from === streamed ? checked.status : streamed;
  const view: StatusView =
    query.error !== null && streamed === null
      ? { kind: "failed" }
      : shown === null || (shown._tag === "reconnecting" && shown.userId === undefined)
        ? { kind: "checking" }
        : { kind: "status", status: shown };

  const checkAgain = async () => {
    if (checking) return;
    setChecking(true);
    const result = await refreshStatus({ environmentId, input: {} });
    setChecking(false);
    if (result._tag === "Success") setChecked({ status: result.value, from: streamed });
  };

  return (
    <SettingsSection id={searchableSetting("slack").id} title={gt("Slack")}>
      <SettingsRow
        title={gt("Connection")}
        description={gt(
          "RuCode reads Slack, read-only, through the MCP gateway CLI on the server's machine, using that CLI's login.",
        )}
        status={<SlackStatus view={view} />}
        control={
          view.kind === "failed" ? (
            <Button size="xs" variant="outline" onClick={query.refresh}>
              {gt("Retry")}
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={checking}
              onClick={() => void checkAgain()}
            >
              {gt("Check again")}
            </Button>
          )
        }
      />
      <SlackCommandRow />
    </SettingsSection>
  );
}

function SlackStatus({ view }: { readonly view: StatusView }) {
  const gt = useGT();
  if (view.kind === "failed") {
    return <span role="status">{gt("Couldn't check the Slack connection")}</span>;
  }
  if (view.kind === "checking") {
    return <span role="status">{gt("Checking…")}</span>;
  }
  const { status } = view;
  const connected = status._tag === "connected";
  return (
    <span role="status" className="flex flex-col gap-1">
      <span className="flex items-center gap-2 text-foreground">
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            connected ? "bg-success" : "bg-muted-foreground/35",
          )}
        />
        {connected
          ? gt("Connected")
          : status._tag === "reconnecting"
            ? gt("Reconnecting")
            : gt("Not connected")}
      </span>
      {status._tag === "not-connected" ? (
        <span>
          <SlackNotConnectedSentence reason={status.reason} command={status.command} />
        </span>
      ) : null}
    </span>
  );
}

function SlackCommandRow() {
  const gt = useGT();
  const stored = useScopedSettings((settings) => settings.slack.command);
  const updateSettings = useUpdateScopedSettings();
  const shown = stored === SLACK_DEFAULT_COMMAND ? "" : stored;
  const title = gt("CLI command");

  return (
    <SettingsRow
      title={title}
      description={gt("The command that starts the MCP gateway CLI on the server's machine.")}
      serverScoped
      settingKeys={["slack"]}
      resetAction={
        shown !== "" ? (
          <SettingResetButton
            ariaLabel={gt("Reset CLI command to default")}
            onClick={() => updateSettings({ slack: { command: SLACK_DEFAULT_COMMAND } })}
          />
        ) : null
      }
      control={
        <DraftInput
          aria-label={title}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={SLACK_DEFAULT_COMMAND}
          value={shown}
          onCommit={(next) => {
            const command = next.trim();
            if (command !== shown) updateSettings({ slack: { command } });
          }}
        />
      }
    />
  );
}
