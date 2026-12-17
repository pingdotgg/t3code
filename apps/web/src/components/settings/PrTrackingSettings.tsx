import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useEnvironmentScope } from "../../state/session";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { resolvePrTracking } from "@t3tools/shared/projectSettings";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection, useSettingsControlLock } from "./settingsLayout";
import { useOptionalSettingsScope } from "./SettingsScopeContext";

export function PrTrackingSettings() {
  const gt = useGT();
  const context = useOptionalSettingsScope();
  const target = context?.target;
  const { environments } = useEnvironments();
  const member = context?.scope.members.find(
    (candidate) =>
      candidate.id === target?.projectId && candidate.environmentId === target.environmentId,
  );
  const environment = environments.find(
    (candidate) => candidate.environmentId === member?.environmentId,
  );
  const repository = member?.repositoryIdentity?.canonicalKey.toLowerCase();
  const writable = useEnvironmentScope(member?.environmentId ?? null, AuthSettingsWriteScope);
  if (
    !context ||
    !member ||
    !environment?.serverConfig?.environment.capabilities.threadPullRequestInbox ||
    !repository ||
    !writable
  )
    return null;
  if (new Set(context.scope.environmentIds).size > 1)
    return (
      <SettingsSection title={gt`PR tracking`}>
        <p>
          <T>Environment-wide setting. Select an environment to change it.</T>
        </p>
      </SettingsSection>
    );
  const settings = environment.serverConfig.settings;
  const overrides = settings.projectSettingsOverrides[member.id]?.prTracking?.[repository];
  return (
    <PrTrackingEditor
      key={JSON.stringify([
        member.environmentId,
        member.id,
        repository,
        settings.prTracking[repository],
        overrides,
      ])}
      member={member}
      settings={environment.serverConfig.settings}
      file={context.projectFiles.get(member.physicalProjectKey) ?? null}
      repository={repository}
    />
  );
}

function PrTrackingEditor({
  member,
  settings,
  file,
  repository,
}: {
  member: import("../../sidebarProjectGrouping").SidebarProjectGroupMember;
  settings: import("@t3tools/contracts").ServerSettings;
  file: import("@t3tools/contracts").T3ProjectFile | null;
  repository: string;
}) {
  const gt = useGT();
  const save = useAtomCommand(serverEnvironment.updateSettings, "PR tracking settings update");
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const project = settings.projectSettingsOverrides[member.id];
  const managedPaths = [`prTracking.${repository}`];
  const lock = useSettingsControlLock({ managedPaths });
  const local = project?.prTracking?.[repository];
  const saved = local ?? settings.prTracking[repository];
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [autoTrack, setAutoTrack] = useState(
    saved?.autoTrack ?? settings.prTracking[repository]?.autoTrack ?? false,
  );
  const [days, setDays] = useState(saved?.followUpDays?.toString() ?? "");
  const [labels, setLabels] = useState(saved?.labels ?? {});
  const [newLabel, setNewLabel] = useState("");
  const effective = resolvePrTracking(settings, member.id, file, repository);
  const names = [...new Set([...Object.keys(effective.labels), ...Object.keys(labels)])].sort();
  const daysNumber = Number(days);
  const validDays =
    days === "" || (Number.isInteger(daysNumber) && daysNumber >= 1 && daysNumber <= 365);
  const saveRules = async () => {
    setSaving(true);
    setFailed(false);
    const rules = { autoTrack, ...(days === "" ? {} : { followUpDays: daysNumber }), labels };
    const result = await save({
      environmentId: member.environmentId,
      input: {
        patch:
          local && project
            ? {
                projectSettingsOverrides: {
                  [member.id]: {
                    ...project,
                    prTracking: { ...project.prTracking, [repository]: rules },
                  },
                },
              }
            : { prTracking: { [repository]: rules } },
      },
    });
    setFailed(result._tag === "Failure");
    setSaving(false);
  };
  return (
    <SettingsSection
      title={gt`PR tracking`}
      description={
        <>
          <span>{repository}</span>
          <span className="block">
            <T>
              Shared rules shown here come from this checkout. Tracking uses the PR’s base branch.
            </T>
          </span>
        </>
      }
    >
      <SettingsRow
        managedPaths={managedPaths}
        title={gt`Track new pull requests automatically`}
        description={gt`Snooze threads when pull requests created here are ready for review.`}
        control={
          <Switch
            aria-label={gt`Track new pull requests automatically`}
            checked={autoTrack}
            onCheckedChange={(checked) => setAutoTrack(Boolean(checked))}
          />
        }
      />
      <SettingsRow
        managedPaths={managedPaths}
        title={gt`Follow-up delay (days)`}
        description={gt`Leave empty to inherit the repository default.`}
        control={
          <Input
            aria-label={gt`Follow-up delay (days)`}
            type="number"
            placeholder={String(
              (local && settings.prTracking[repository]?.followUpDays) ??
                file?.prTracking?.followUpDays ??
                4,
            )}
            min={1}
            max={365}
            value={days}
            onChange={(event) => setDays(event.target.value)}
            className="w-24"
          />
        }
      />
      {names.map((name) => {
        const rule = labels[name];
        return (
          <SettingsRow
            managedPaths={managedPaths}
            key={name}
            title={name}
            description={effective.labels[name]?.text}
            control={
              <Select
                value={rule?.action ?? "inherit"}
                onValueChange={(value) => {
                  if (
                    value !== "inherit" &&
                    value !== "wake" &&
                    value !== "status" &&
                    value !== "ignore"
                  )
                    return;
                  setLabels((previous) => {
                    const next = { ...previous };
                    if (value === "inherit") {
                      const text = next[name]?.text;
                      if (text === undefined) delete next[name];
                      else next[name] = { text };
                    } else next[name] = { ...next[name], action: value };
                    return next;
                  });
                }}
              >
                <SelectTrigger className="w-36" aria-label={name}>
                  <SelectValue>
                    {(value: string | null) =>
                      value === "wake"
                        ? gt`Bring back`
                        : value === "status"
                          ? gt`Show status`
                          : value === "ignore"
                            ? gt`Ignore`
                            : gt`Inherit`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="inherit">
                    <T>Inherit</T>
                  </SelectItem>
                  <SelectItem value="wake">
                    <T>Bring back</T>
                  </SelectItem>
                  <SelectItem value="status">
                    <T>Show status</T>
                  </SelectItem>
                  <SelectItem value="ignore">
                    <T>Ignore</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          >
            <Input
              maxLength={200}
              aria-label={gt`Label status text`}
              disabled={!lock.writable}
              aria-description={lock.reason}
              title={lock.reason}
              placeholder={gt`Inherit status text`}
              value={rule?.text ?? ""}
              onChange={(event) => {
                const text = event.target.value;
                setLabels((previous) => {
                  const next = { ...previous };
                  const action = next[name]?.action;
                  if (!text && action === undefined) delete next[name];
                  else
                    next[name] = {
                      ...(action === undefined ? {} : { action }),
                      ...(text ? { text } : {}),
                    };
                  return next;
                });
              }}
            />
          </SettingsRow>
        );
      })}
      <SettingsRow
        managedPaths={managedPaths}
        title={gt`Add label rule`}
        control={
          <div className="flex gap-2">
            <Input
              aria-label={gt`Label name`}
              value={newLabel}
              onChange={(event) => setNewLabel(event.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!newLabel.trim()}
              onClick={() => {
                const name = newLabel.trim();
                setLabels((previous) => ({
                  ...previous,
                  [name]: previous[name] ?? { action: "status" },
                }));
                setNewLabel("");
              }}
            >
              <T>Add</T>
            </Button>
          </div>
        }
      />
      <SettingsRow
        managedPaths={managedPaths}
        title={gt`Save personal rules`}
        description={
          failed ? (
            <span role="alert">
              <T>Couldn’t save PR tracking settings. Try again.</T>
            </span>
          ) : undefined
        }
        control={
          <Button size="sm" disabled={saving || !validDays} onClick={() => void saveRules()}>
            <T>Save</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Set up shared rules`}
        description={gt`Copy a prompt for an agent to propose repository rules.`}
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              copyToClipboard(
                "Read this repo’s contribution guide, workflows, and PR labels. Set up PR tracking in t3.json under prTracking. Use followUpDays (default 4) and a labels map with action (wake, status, ignore) and optional text. Preserve existing settings, keep my preferences local and show the diff with evidence.",
                undefined,
              )
            }
          >
            {isCopied ? <T>Copied</T> : <T>Copy prompt</T>}
          </Button>
        }
      />
    </SettingsSection>
  );
}
