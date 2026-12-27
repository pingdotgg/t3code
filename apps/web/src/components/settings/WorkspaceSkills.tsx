import { useAtomValue } from "@effect/atom-react";
import type { InstalledSkill } from "@t3tools/contracts/agentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { useGT, T, useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useManagedPolicy } from "../../state/managedPolicy";
import {
  type EnvironmentQueryView,
  formatEnvironmentQueryError,
  useEnvironmentQuery,
} from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProfiles } from "../sidebar/ProfileSwitcher";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SettingsSection } from "./settingsLayout";

type SkillScope = NonNullable<ServerSettings["skillProfileScopes"]>[string];

interface WorkspaceSkillsProps {
  environmentId: EnvironmentId;
  settings: ServerSettings;
  canEdit: boolean;
}

export function WorkspaceSkills(props: WorkspaceSkillsProps) {
  const { environmentId } = props;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.skillProfileScopes === true,
  );
  const installed = useEnvironmentQuery(
    supported ? serverEnvironment.installedSkills({ environmentId, input: {} }) : null,
  );
  return <WorkspaceSkillsView {...props} installed={installed} />;
}

export function WorkspaceSkillsView({
  environmentId,
  settings,
  canEdit,
  installed,
}: WorkspaceSkillsProps & {
  installed: Pick<
    EnvironmentQueryView<ReadonlyArray<InstalledSkill>, unknown>,
    "data" | "error" | "isPending"
  >;
}) {
  const gt = useGT();
  const m = useMessages();
  const policy = useManagedPolicy(environmentId);
  const { active, profiles, query } = useProfiles(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [editing, setEditing] = useState<{ name: string; scope: SkillScope } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sources = new Map<string, Set<string>>();
  for (const skill of installed.data ?? []) {
    const name = skill.name.toLowerCase();
    const paths = sources.get(name) ?? new Set<string>();
    paths.add(`${skill.provider} · ${skill.path}`);
    sources.set(name, paths);
  }
  const scopes = new Map(
    Object.entries(settings.skillProfileScopes ?? {}).map(
      ([name, scope]) => [name.toLowerCase(), scope] as const,
    ),
  );
  const names = [...new Set([...sources.keys(), ...scopes.keys()])].toSorted();
  const writable = canEdit && !!active && query.isSuccess && installed.data !== null;
  return (
    <SettingsSection
      id="workspace-skills"
      title={gt`Skills`}
      description={gt`Review installed paths before enabling a skill. Rules apply by name to new sessions. Provider-native discovery and terminals can bypass these filters.`}
    >
      {installed.error && (
        <p role="alert" className="px-4 py-3 text-sm text-destructive">
          {installed.error}
        </p>
      )}
      {names.length === 0 && !installed.isPending && !installed.error && (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>No installed skills reported. Install trusted skills in your provider first.</T>
        </p>
      )}
      {names.map((name) => {
        const paths = sources.get(name);
        const saved = scopes.get(name) ?? "global";
        const off = isSkillDisabled(settings.disabledSkills, name);
        const allowed =
          writable &&
          !isManagedSettingPath(policy, `skillProfileScopes.${name}`) &&
          !(off && isManagedSettingPath(policy, "disabledSkills"));
        const draft = editing?.name === name ? editing.scope : undefined;
        const valid =
          draft !== undefined &&
          (draft === "disabled" ||
            (!!paths &&
              (draft === "global" ||
                (draft.length > 0 &&
                  draft.every((id) =>
                    profiles.some((profile) => profile.id === id && !profile.archived),
                  )))));
        const commit = async () => {
          if (!allowed || !valid || busy || draft === undefined) return;
          setBusy(true);
          setError(null);
          try {
            const result = await save({
              environmentId,
              input: {
                patch: {
                  skillProfileScopes: { [name]: draft },
                  ...(off && draft !== "disabled"
                    ? {
                        disabledSkills: settings.disabledSkills.filter(
                          (item) => item.toLowerCase() !== name,
                        ),
                      }
                    : {}),
                },
              },
            });
            if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
            else setEditing(null);
          } finally {
            setBusy(false);
          }
        };
        return (
          <div key={name} className="space-y-2 px-4 py-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="break-all font-medium">{name}</div>
                <div className="break-words text-xs text-muted-foreground">
                  {installed.data && !paths
                    ? gt`Not installed`
                    : off || saved === "disabled"
                      ? gt`Disabled`
                      : saved === "global"
                        ? gt`All profiles`
                        : saved
                            .map((id) => profiles.find((p) => p.id === id)?.name ?? id)
                            .join(", ")}
                </div>
              </div>
              <Button
                size="compact"
                variant="outline"
                disabled={busy || (!allowed && draft === undefined)}
                onClick={() => {
                  setError(null);
                  setEditing(
                    draft !== undefined
                      ? null
                      : {
                          name,
                          scope: !paths
                            ? "disabled"
                            : (off || saved === "disabled") && active
                              ? [active.id]
                              : saved,
                        },
                  );
                }}
              >
                {draft === undefined ? gt`Edit` : gt`Cancel`}
              </Button>
            </div>
            {draft !== undefined && (
              <fieldset className="grid gap-2" disabled={busy || !allowed}>
                {[...(paths ?? [])].map((source) => (
                  <div key={source} className="break-all font-mono text-xs">
                    {source}
                  </div>
                ))}
                <ToggleGroup
                  aria-label={gt`Profile access`}
                  value={[typeof draft === "string" ? draft : "selected"]}
                  onValueChange={([value]) => {
                    if (value === "disabled" || value === "global")
                      setEditing({ name, scope: value });
                    else if (value === "selected" && active)
                      setEditing({ name, scope: [active.id] });
                  }}
                >
                  <ToggleGroupItem value="selected" disabled={!paths}>
                    <T>Selected profiles</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="global" disabled={!paths}>
                    <T>All profiles</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="disabled">
                    <T>Disabled</T>
                  </ToggleGroupItem>
                </ToggleGroup>
                {typeof draft !== "string" &&
                  profiles.map((profile) => (
                    <label key={profile.id} className="flex items-center gap-2">
                      <Checkbox
                        checked={draft.includes(profile.id)}
                        disabled={profile.archived && !draft.includes(profile.id)}
                        onCheckedChange={(checked) =>
                          setEditing({
                            name,
                            scope: checked
                              ? [...draft, profile.id]
                              : draft.filter((id) => id !== profile.id),
                          })
                        }
                      />
                      {profile.name}
                    </label>
                  ))}
                {error && <p role="alert">{error}</p>}
                <div>
                  <Button
                    size="sm"
                    disabled={!valid || busy || !allowed}
                    onClick={() => void commit()}
                  >
                    {off && draft !== "disabled" ? gt`Enable and save` : gt`Save`}
                  </Button>
                </div>
              </fieldset>
            )}
          </div>
        );
      })}
    </SettingsSection>
  );
}
