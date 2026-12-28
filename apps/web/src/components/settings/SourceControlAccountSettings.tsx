import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlProviderAuth } from "@t3tools/contracts/sourceControl";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { BookMarkedIcon, EyeIcon, EyeOffIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { T, useGT, Var } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { environmentProjects } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import {
  accountOverrides,
  accountRuleCandidates,
  effectiveHostAccount,
  groupHostAccounts,
  nextAccountRules,
  emptyHostAccountGroup,
  newOverrideAccount,
  nextHostAccountChoices,
  withSavedRuleHosts,
} from "./SourceControlAccountSettings.logic";
import { SettingsInset } from "./SettingsInset";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { SettingsInertControl, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  accountRuleLabels,
  projectRepositoryOn,
  readHostCredentialSettings,
  sourceControlClients,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@t3tools/client-runtime/source-control-clients";
import { redactedPlaceholder } from "./RedactedSensitiveText";

/** Sentinel select value for "follow the CLI's active login"; logins never contain spaces. */
const ACTIVE_ACCOUNT = "active cli account";

function RedactedLogin(props: {
  readonly account: string;
  readonly revealed: boolean;
  readonly label?: string;
  readonly onToggle?: () => void;
}) {
  const gt = useGT();
  const content = props.revealed ? (
    <span className="min-w-0 truncate font-mono">{props.account}</span>
  ) : (
    <span className="min-w-0 truncate font-mono">
      <span className="select-none blur-xs" aria-hidden>
        {redactedPlaceholder(props.account)}
      </span>
      <span className="sr-only">{props.label ?? gt`Hidden account`}</span>
    </span>
  );
  return props.onToggle ? (
    <button
      type="button"
      className="min-w-0 cursor-pointer rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      aria-label={
        props.revealed
          ? gt`Toggle source control account visibility: ${{ account: props.account }}`
          : gt`Toggle source control account visibility`
      }
      aria-pressed={props.revealed}
      onClick={props.onToggle}
    >
      {content}
    </button>
  ) : (
    content
  );
}

/** A login picker; with a `defaultLabel`, its first entry follows whatever the next rule picks. */
function HostAccountSelect(props: {
  readonly value: string | undefined;
  readonly accounts: ReadonlyArray<string>;
  readonly defaultLabel?: ReactNode;
  readonly revealed: boolean;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onChange: (account: string | null) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={props.value ?? ACTIVE_ACCOUNT}
      disabled={props.disabled}
      onValueChange={(value) => {
        if (typeof value !== "string") return;
        props.onChange(value === ACTIVE_ACCOUNT ? null : value);
      }}
    >
      <SelectTrigger size="sm" aria-label={props.ariaLabel}>
        <SelectValue>
          {(value: string) =>
            value === ACTIVE_ACCOUNT ? (
              props.defaultLabel
            ) : (
              <RedactedLogin revealed={props.revealed} account={value} />
            )
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {props.defaultLabel === undefined ? null : (
          <SelectItem value={ACTIVE_ACCOUNT}>{props.defaultLabel}</SelectItem>
        )}
        {props.accounts.map((account, index) => (
          <SelectItem key={account} value={account}>
            <RedactedLogin
              revealed={props.revealed}
              account={account}
              label={gt`Account ${{ number: index + 1 }}`}
            />
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function DefaultAccountLabel(props: {
  readonly account: string | null;
  readonly revealed: boolean;
}) {
  return (
    <span className="min-w-0 truncate">
      {props.account ? (
        <T>
          Default (<RedactedLogin revealed={props.revealed} account={props.account} />)
        </T>
      ) : (
        <T>Default</T>
      )}
    </span>
  );
}

function AccountOverrideRow(props: {
  readonly kind: "owner" | "repository";
  readonly name: string;
  readonly account: string;
  readonly accounts: ReadonlyArray<string>;
  readonly revealed: boolean;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onChange: (account: string | null) => void;
}) {
  const gt = useGT();
  const stale = !props.accounts.includes(props.account);
  const Icon = props.kind === "owner" ? UsersIcon : BookMarkedIcon;
  return (
    <SettingsItem
      className="px-3"
      icon={<Icon aria-hidden />}
      name={props.name}
      status={stale ? { tone: "warning" } : undefined}
      detail={
        stale ? (
          <T>No longer signed in, so the default is used</T>
        ) : props.kind === "owner" ? (
          <T>All of this owner&apos;s repositories</T>
        ) : undefined
      }
      actions={
        <>
          <div className="w-52 max-sm:w-32">
            <HostAccountSelect
              value={props.account}
              accounts={props.accounts}
              revealed={props.revealed}
              disabled={props.disabled}
              ariaLabel={props.ariaLabel}
              onChange={props.onChange}
            />
          </div>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            disabled={props.disabled}
            aria-label={gt`Remove the exception for ${{ name: props.name }}`}
            onClick={() => props.onChange(null)}
          >
            <XIcon />
          </Button>
        </>
      }
    />
  );
}

function AddAccountOverrideMenu(props: {
  readonly owners: ReadonlyArray<string>;
  readonly repositories: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onAdd: (kind: "owner" | "repository", name: string) => void;
}) {
  const empty = props.owners.length === 0 && props.repositories.length === 0;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button type="button" size="sm" variant="outline" disabled={props.disabled || empty} />
        }
      >
        <PlusIcon />
        <T>Add exception</T>
      </MenuTrigger>
      <MenuPopup align="end" className="max-h-80">
        {props.owners.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Repository owners</T>
            </MenuGroupLabel>
            {props.owners.map((owner) => (
              <MenuItem key={owner} onClick={() => props.onAdd("owner", owner)}>
                <UsersIcon aria-hidden />
                {owner}
              </MenuItem>
            ))}
          </MenuGroup>
        ) : null}
        {props.repositories.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Repositories</T>
            </MenuGroupLabel>
            {props.repositories.map((repository) => (
              <MenuItem key={repository} onClick={() => props.onAdd("repository", repository)}>
                <BookMarkedIcon aria-hidden />
                {repository}
              </MenuItem>
            ))}
          </MenuGroup>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function SourceControlAccountSettings({
  environmentId,
  definition,
  credentials,
  auth,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly auth: SourceControlProviderAuth;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const { hosts } = useEnvironmentSettings(environmentId, (settings) =>
    readHostCredentialSettings(settings, definition.kind),
  );
  const { label } = definition;
  const { cliName } = credentials;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${label} account settings`,
  });
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const groups = withSavedRuleHosts(groupHostAccounts(auth.accounts ?? []), hosts);
  const writable = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const identities = credentials.accountRules
    ? projects
        .filter((project) => project.environmentId === environmentId)
        .map((project) => project.repositoryIdentity)
    : [];

  const save = async (host: string, change: Parameters<typeof nextHostAccountChoices>[2]) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          sourceControlHosts: {
            [definition.kind]: { hosts: nextHostAccountChoices(hosts, host, change) },
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") onSaved();
  };

  if (groups.length === 0) return null;

  return (
    <SettingsSection
      title={gt`Accounts`}
      description={
        <T>
          Which{" "}
          <code className="font-mono text-foreground">
            <Var>{cliName}</Var>
          </code>{" "}
          login T3 Code uses on each <Var>{label}</Var> host.
        </T>
      }
      titleAction={
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={() => setRevealed((current) => !current)}
              aria-label={
                revealed ? gt`Hide ${{ label }} accounts` : gt`Reveal ${{ label }} accounts`
              }
              aria-pressed={revealed}
            />
          }
          label={revealed ? gt`Hide accounts` : gt`Show accounts`}
        >
          {revealed ? <EyeOffIcon /> : <EyeIcon />}
        </SharedTooltipTrigger>
      }
    >
      {groups.map((group) => {
        const choice = hosts[group.host];
        const enabled = choice?.enabled ?? true;
        const stalePin =
          choice?.account !== undefined && !group.selectable.includes(choice.account);
        const disabled = saving || !enabled || !writable;
        const labels = accountRuleLabels(definition.kind, group.host, identities);
        const overrides = accountOverrides(labels, choice);
        // Overrides only matter where there is more than one login; saved ones stay visible.
        const showOverrides =
          credentials.accountRules === true &&
          (group.selectable.length > 1 || overrides.length > 0);
        const candidates = accountRuleCandidates(labels, choice);
        const notes = [
          ...(stalePin
            ? [
                <SettingsNote
                  key="stale"
                  tone="warning"
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={saving}
                      onClick={() => void save(group.host, { account: null })}
                    >
                      <T>Use active login</T>
                    </Button>
                  }
                >
                  <T>
                    The chosen login is no longer signed in, so the active <Var>{cliName}</Var>{" "}
                    login is used.
                  </T>
                </SettingsNote>,
              ]
            : []),
          ...(group.environmentVariable
            ? [
                <SettingsNote key="variable" tone="warning">
                  <T>
                    <Var>{group.environmentVariable}</Var> is set on the server and is used instead
                    of the account chosen here.
                  </T>
                </SettingsNote>,
              ]
            : []),
          ...group.broken.map((entry) => (
            <SettingsNote key={`broken:${entry.account}`} tone="warning">
              <T>
                <RedactedLogin
                  revealed={revealed}
                  account={entry.account}
                  onToggle={() => setRevealed((current) => !current)}
                />{" "}
                can&apos;t be used:{" "}
                <Var>{entry.error ?? gt`${{ cliName }} says this login is no longer valid.`}</Var>
              </T>
            </SettingsNote>
          )),
        ];
        return (
          <Fragment key={group.host}>
            <SettingsRow
              title={<span dir="ltr">{group.host}</span>}
              description={
                group.selectable.length === 1 && group.selectable[0] !== undefined ? (
                  <span className="flex min-w-0 items-center gap-1">
                    <T>Signed in as</T>
                    <RedactedLogin
                      revealed={revealed}
                      account={group.selectable[0]}
                      onToggle={() => setRevealed((current) => !current)}
                    />
                  </span>
                ) : undefined
              }
              control={
                <Switch
                  checked={enabled}
                  disabled={saving || !writable}
                  aria-label={gt`Use ${{ label }} on ${{ host: group.host }}`}
                  onCheckedChange={(checked) => void save(group.host, { enabled: checked })}
                />
              }
            >
              {notes.length > 0 ? <div className="space-y-2 pb-3">{notes}</div> : null}
            </SettingsRow>
            {group.selectable.length > 1 ? (
              <SettingsRow
                title={credentials.accountRules ? gt`Default account` : gt`Account`}
                description={
                  group.activeAccount && (stalePin || choice?.account === undefined) ? (
                    <span className="flex min-w-0 items-center gap-1">
                      <T>Now</T>
                      <RedactedLogin
                        revealed={revealed}
                        account={group.activeAccount}
                        onToggle={() => setRevealed((current) => !current)}
                      />
                    </span>
                  ) : undefined
                }
                control={
                  <HostAccountSelect
                    value={stalePin ? undefined : choice?.account}
                    accounts={group.selectable}
                    defaultLabel={
                      <span className="min-w-0 truncate">
                        <T>
                          Active <Var>{cliName}</Var> login
                        </T>
                      </span>
                    }
                    revealed={revealed}
                    disabled={disabled}
                    ariaLabel={gt`${{ label }} account for ${{ host: group.host }}`}
                    onChange={(account) => void save(group.host, { account })}
                  />
                }
              />
            ) : null}
            {showOverrides ? (
              <SettingsRow
                title={gt`Exceptions`}
                description={
                  candidates.owners.length === 0 && candidates.repositories.length === 0
                    ? gt`Add a project from ${{ host: group.host }} to use another account for it.`
                    : gt`Use another account for one owner or repository.`
                }
                control={
                  <AddAccountOverrideMenu
                    owners={candidates.owners}
                    repositories={candidates.repositories}
                    disabled={disabled || group.selectable.length < 2}
                    onAdd={(kind, name) => {
                      const account = newOverrideAccount(group, choice, kind, name);
                      if (account === null) return;
                      void save(
                        group.host,
                        kind === "owner"
                          ? { owners: nextAccountRules(choice?.owners, name, account) }
                          : {
                              repositories: nextAccountRules(choice?.repositories, name, account),
                            },
                      );
                    }}
                  />
                }
              >
                {overrides.length > 0 ? (
                  <SettingsInset divided className="mb-3">
                    {overrides.map((override) => (
                      <AccountOverrideRow
                        key={`${override.kind}:${override.name}`}
                        kind={override.kind}
                        name={override.name}
                        account={override.account}
                        accounts={group.selectable}
                        revealed={revealed}
                        disabled={disabled}
                        ariaLabel={
                          override.kind === "owner"
                            ? gt`${{ label }} account for ${{ owner: override.name }} on ${{ host: group.host }}`
                            : gt`${{ label }} account for ${{ repository: override.name }} on ${{ host: group.host }}`
                        }
                        onChange={(account) =>
                          void save(
                            group.host,
                            override.kind === "owner"
                              ? { owners: nextAccountRules(choice?.owners, override.name, account) }
                              : {
                                  repositories: nextAccountRules(
                                    choice?.repositories,
                                    override.name,
                                    account,
                                  ),
                                },
                          )
                        }
                      />
                    ))}
                  </SettingsInset>
                ) : null}
              </SettingsRow>
            ) : null}
          </Fragment>
        );
      })}
    </SettingsSection>
  );
}

/** A project's own login, in its source control settings, for a forge with account rules. */
export function ProjectSourceControlAccountRow({
  environmentId,
  projectId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly environmentLabel: string | null;
}) {
  const gt = useGT();
  const project = useAtomValue(
    environmentProjects.projectAtom(scopeProjectRef(environmentId, projectId)),
  );
  const definition =
    project?.repositoryIdentity?.provider === undefined
      ? undefined
      : sourceControlClients.find(project.repositoryIdentity.provider);
  const ruled = definition?.credentials?.accountRules === true ? definition : undefined;
  const discovery = useEnvironmentQuery(
    ruled === undefined ? null : sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const settings = useEnvironmentSettings(environmentId, (value) =>
    ruled === undefined ? null : readHostCredentialSettings(value, ruled.kind),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save repository account",
  });
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const writable = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const target =
    ruled === undefined ? null : projectRepositoryOn(ruled.kind, project?.repositoryIdentity);
  const auth = discovery.data?.sourceControlProviders.find(
    (provider) => provider.kind === ruled?.kind,
  )?.auth;
  // Until discovery answers nothing is known; after, a host it no longer lists keeps the row so a
  // saved override can still be cleared.
  const group =
    target === null || discovery.data === null
      ? undefined
      : (groupHostAccounts(auth?.accounts ?? []).find((entry) => entry.host === target.host) ??
        emptyHostAccountGroup(target.host));
  if (ruled === undefined || settings === null || target === null || group === undefined) {
    return null;
  }
  const choice = settings.hosts[target.host];
  const rule = choice?.repositories?.[target.repository.toLowerCase()];
  if (group.selectable.length < 2 && rule === undefined) return null;
  const stale = rule !== undefined && !group.selectable.includes(rule);
  const { owner, repository } = target;
  const save = async (account: string | null) => {
    setSaving(true);
    await updateSettings({
      environmentId,
      input: {
        patch: {
          sourceControlHosts: {
            [ruled.kind]: {
              hosts: nextHostAccountChoices(settings.hosts, target.host, {
                repositories: nextAccountRules(choice?.repositories, repository, account),
              }),
            },
          },
        },
      },
    });
    setSaving(false);
  };
  const label = ruled.label;
  const picker = (
    <div className="flex items-center gap-1">
      <Button
        size="icon-sm"
        variant="ghost-muted"
        onClick={() => setRevealed((current) => !current)}
        aria-label={revealed ? gt`Hide ${{ label }} accounts` : gt`Reveal ${{ label }} accounts`}
        aria-pressed={revealed}
      >
        {revealed ? <EyeOffIcon /> : <EyeIcon />}
      </Button>
      {stale ? (
        <Button
          size="sm"
          variant="outline"
          disabled={saving || !writable}
          onClick={() => void save(null)}
        >
          <T>Clear override</T>
        </Button>
      ) : null}
      <HostAccountSelect
        value={stale ? undefined : rule}
        accounts={group.selectable}
        defaultLabel={
          <DefaultAccountLabel
            account={effectiveHostAccount(group, choice, owner)}
            revealed={revealed}
          />
        }
        revealed={revealed}
        disabled={saving || !writable || choice?.enabled === false}
        ariaLabel={gt`${{ label }} account for ${{ repository }}`}
        onChange={(account) => void save(account)}
      />
    </div>
  );
  return (
    <SettingsRow
      id={`project-source-control-account-${environmentId}-${projectId}`}
      title={
        environmentLabel
          ? gt`${{ label }} account, ${{ environment: environmentLabel }}`
          : gt`${{ label }} account`
      }
      description={
        group.environmentVariable
          ? gt`${{ variable: group.environmentVariable }} is set on the server, so it overrides this choice until it is unset.`
          : stale
            ? gt`The chosen login is no longer signed in, so the default account is used.`
            : gt`Reads and writes pull requests in ${{ repository }}. Default follows the ${{ owner }} owner.`
      }
      control={
        writable ? (
          picker
        ) : (
          <SettingsInertControl
            reason={
              environmentLabel
                ? gt`This connection lacks permission to change settings on ${{ environments: environmentLabel }}.`
                : gt`This connection lacks permission to change settings on the selected environment.`
            }
          >
            {picker}
          </SettingsInertControl>
        )
      }
    />
  );
}
