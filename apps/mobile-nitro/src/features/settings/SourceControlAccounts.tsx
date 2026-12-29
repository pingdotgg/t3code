import { useAtomValue } from "@effect/atom-react";
import {
  accountRuleChange,
  type HostAccountSettings,
  hostAccountSettings,
  hostAccountsNote,
  hostAccountsUpdate,
  newOverrideAccount,
  projectAccountChoice,
  ruledForge,
} from "@t3tools/client-runtime/source-control-accounts";
import {
  readHostCredentialSettings,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { SourceControlProviderAuth } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { commandError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import type { MenuItem } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, ToggleRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { queueSettingsSave } from "./settingsWrites.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Logins can't contain spaces, so this never names one. */
const DEFAULT = "default login";

type HostChoice = HostAccountSettings["choice"];
type AccountChange = ReturnType<Parameters<typeof hostAccountsUpdate>[3]>;

function useAccountSave() {
  const m = useMessages();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  return {
    saving,
    problem,
    save: async (
      environmentId: EnvironmentId,
      shown: ServerSettings,
      patchOf: (settings: ServerSettings) => ServerSettingsPatch,
    ) => {
      setSaving(true);
      setProblem(undefined);
      const result = await queueSettingsSave(
        environmentId,
        (settings) => patchOf(settings ?? shown),
        (patch) =>
          runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId, input: { patch } },
            { reportFailure: false },
          ),
      );
      setSaving(false);
      if (result._tag === "Success") return true;
      setProblem(commandError(result) ?? m(msg("The settings could not be saved.")));
      return false;
    },
  };
}

const loginItems = (accounts: ReadonlyArray<string>, current: string | null): MenuItem[] =>
  accounts.map((account) => ({ id: account, title: account, group: "", on: account === current }));

/** Which login each host of a forge uses on one environment, and who gets another one. */
export function SourceControlAccountSections(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly auth: SourceControlProviderAuth;
  readonly scanning: boolean;
  /** Why a policy keeps the logins as they are. */
  readonly managed: string | undefined;
  readonly disabled: boolean;
  readonly onScan: () => void;
}) {
  const m = useMessages();
  const { definition, credentials } = props;
  const { environmentId, serverConfig } = props.environment;
  const { hosts } = readHostCredentialSettings(serverConfig.settings, definition.kind);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const { saving, problem, save } = useAccountSave();
  const [changedHost, setChangedHost] = useState<string | null>(null);
  const settings = hostAccountSettings(
    definition,
    hosts,
    props.auth,
    projects.filter((project) => project.environmentId === environmentId),
    !props.disabled && props.managed === undefined,
  );
  const tracked = useAtomValue(
    sourceControlEnvironment.trackedRepositories(environmentId, settings.paths),
  );
  const entries = settings.entries(AsyncResult.getOrElse(tracked, () => []));
  if (entries.length === 0) {
    return (
      <GroupedSection
        title={m(msg("Accounts"))}
        footer={m(
          msg`Sign in with ${{ command: credentials.loginCommand }} on the server host, then scan again.`,
        )}
      >
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Scan again"))}
          busy={props.scanning}
          busyTitle={m(msg("Scanning…"))}
          spinner
          onPress={props.onScan}
        />
      </GroupedSection>
    );
  }
  const change = (host: string, next: AccountChange | ((now: HostChoice) => AccountChange)) => {
    setChangedHost(host);
    void save(environmentId, serverConfig.settings, (latest) =>
      hostAccountsUpdate(latest, definition.kind, host, (now) =>
        typeof next === "function" ? next(now) : next,
      ),
    ).then((saved) => {
      if (saved) props.onScan();
    });
  };
  const sections = entries.flatMap((entry): ReactNode[] => {
    const { group, enabled, pinned } = entry;
    const { host, selectable, activeAccount } = group;
    const locked = props.disabled || saving || props.managed !== undefined;
    const active = activeAccount
      ? m(msg`Active ${{ cli: credentials.cliName }} login (${{ account: activeAccount }})`)
      : m(msg`Active ${{ cli: credentials.cliName }} login`);
    const note = [hostAccountsNote(entry, credentials.cliName, m), props.managed]
      .filter(Boolean)
      .join(" ");
    return [
      <GroupedSection
        key={host}
        title={host}
        separated
        problem={host === changedHost ? problem : undefined}
        {...(note === "" ? {} : { footer: note })}
      >
        <ToggleRow
          title={m(msg("Use this host"))}
          value={enabled}
          disabled={locked}
          onChange={(value) => change(host, { enabled: value })}
        />
        {selectable.length === 1 ? (
          <MatrixListRow oneLine title={m(msg("Signed in as"))} value={selectable[0]!} />
        ) : selectable.length > 1 ? (
          <MatrixListRow
            oneLine
            title={credentials.accountRules ? m(msg("Default account")) : m(msg("Account"))}
            value={pinned ?? activeAccount ?? active}
            disabled={locked || !enabled}
            {...(locked || !enabled
              ? {}
              : {
                  menu: {
                    items: [
                      { id: DEFAULT, title: active, group: "", on: pinned === null },
                      ...loginItems(selectable, pinned),
                    ],
                    onSelect: (id) => change(host, { account: id === DEFAULT ? null : id }),
                  },
                })}
          />
        ) : null}
        {entry.stalePin ? (
          <MatrixListRow
            oneLine
            tone="action"
            title={m(msg("Use active login"))}
            disabled={locked}
            onPress={() => change(host, { account: null })}
          />
        ) : null}
        {group.broken.map(({ account, error }) => (
          <MatrixListRow
            key={account}
            oneLine
            title={account}
            value={m(msg("Can't be used"))}
            chevron
            onPress={() =>
              void showAlert(
                account,
                error ?? m(msg`${{ cli: credentials.cliName }} reports this login as invalid.`),
              )
            }
          />
        ))}
      </GroupedSection>,
      ...(entry.showOverrides
        ? [
            <OverridesSection
              key={`${host}:overrides`}
              entry={entry}
              title={entries.length > 1 ? m(msg`Overrides · ${{ host }}`) : m(msg("Overrides"))}
              disabled={locked || !enabled}
              onChange={(kind, name, account) =>
                change(host, (now) => accountRuleChange(now, kind, name, account))
              }
            />,
          ]
        : []),
    ];
  });
  return <>{sections}</>;
}

function OverridesSection(props: {
  readonly entry: HostAccountSettings;
  readonly title: string;
  readonly disabled: boolean;
  readonly onChange: (kind: "owner" | "repository", name: string, account: string | null) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { entry, disabled, onChange } = props;
  const { group, choice, overrides, candidates } = entry;
  const owners = m(msg("Repository owners"));
  const repositories = m(msg("Repositories"));
  const addable = [
    ...candidates.owners.map((name) => ({
      id: `owner:${name}`,
      title: name,
      group: owners,
      on: false,
    })),
    ...candidates.repositories.map((name) => ({
      id: `repository:${name}`,
      title: name,
      group: repositories,
      on: false,
    })),
  ];
  const canAdd = !disabled && addable.length > 0 && group.selectable.length > 1;
  return (
    <GroupedSection
      title={props.title}
      separated
      footer={m(msg("Use another login for one owner or repository."))}
    >
      {overrides.map(({ kind, name, account }) => (
        <MatrixListRow
          key={`${kind}:${name}`}
          oneLine
          leading={
            <Icon name={kind === "owner" ? "person.2" : "folder"} size={20} color={theme.icon} />
          }
          title={name}
          value={account}
          note={
            group.selectable.includes(account)
              ? null
              : { tone: "warning", text: msg("Signed out. Uses the default.") }
          }
          disabled={disabled}
          {...(disabled
            ? {}
            : {
                menu: {
                  items: [
                    ...loginItems(group.selectable, account),
                    { id: DEFAULT, title: m(msg("Remove override")), group: "", on: false },
                  ],
                  onSelect: (id) => onChange(kind, name, id === DEFAULT ? null : id),
                },
              })}
        />
      ))}
      <MatrixListRow
        oneLine
        leading={<Icon name="plus" size={20} color={theme.primaryText} />}
        tone="action"
        title={m(msg("Add override"))}
        disabled={!canAdd}
        {...(canAdd
          ? {
              menu: {
                items: addable,
                onSelect: (id) => {
                  const kind = id.startsWith("owner:") ? "owner" : "repository";
                  const name = id.slice(kind.length + 1);
                  const account = newOverrideAccount(group, choice, kind, name);
                  if (account !== null) onChange(kind, name, account);
                },
              },
            }
          : {})}
      />
    </GroupedSection>
  );
}

/** The selected project's own login on its forge, on every environment that has a checkout. */
export function ProjectAccountSection(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const { saving, problem, save } = useAccountSave();
  // A repository's login is a setting of its environment, so its checkouts there share one row.
  const checkouts = props.targets
    .flatMap(({ environment, projectId, settings }) => {
      const identity = projects.find(
        (project) =>
          project.environmentId === environment.environmentId && project.id === projectId,
      )?.repositoryIdentity;
      return ruledForge(identity) === undefined ? [] : [{ environment, identity, settings }];
    })
    .filter(
      ({ environment }, index, all) =>
        all.findIndex((other) => other.environment.environmentId === environment.environmentId) ===
        index,
    );
  const discoveries = useAtomValue(
    sourceControlEnvironment.discoveries(
      checkouts.map(({ environment }) => environment.environmentId),
    ),
  );
  const rows = checkouts.flatMap(({ environment, identity, settings }) => {
    const discovery = discoveries.get(environment.environmentId);
    const account = projectAccountChoice(
      settings,
      identity,
      discovery === undefined ? null : AsyncResult.getOrElse(discovery, () => null),
    );
    return account === null ? [] : [{ environment, account }];
  });
  const first = rows[0]?.account;
  if (first === undefined) return null;
  const variable = rows.find(({ account }) => account.group.environmentVariable !== null)?.account
    .group.environmentVariable;
  return (
    <GroupedSection
      title={m(msg`${{ label: first.definition.label }} account`)}
      separated
      problem={problem}
      footer={
        variable
          ? m(msg`${{ variable }} is set on the server and overrides this choice.`)
          : m(msg`Pull requests in ${{ repository: first.repository }} use this login.`)
      }
    >
      {rows.map(({ environment, account }) => {
        const { rule, stale, defaultAccount, group } = account;
        const fallback = defaultAccount
          ? m(msg`Default (${{ account: defaultAccount }})`)
          : m(msg({ context: "the default login" })`Default`);
        const disabled = props.disabled || saving || !account.enabled;
        return (
          <MatrixListRow
            key={environment.environmentId}
            oneLine
            title={rows.length > 1 ? environment.label : m(msg("Account"))}
            value={rule === undefined || stale ? fallback : rule}
            note={stale ? { tone: "warning", text: msg("Signed out. Uses the default.") } : null}
            disabled={disabled}
            {...(disabled
              ? {}
              : {
                  menu: {
                    items: [
                      { id: DEFAULT, title: fallback, group: "", on: rule === undefined },
                      ...loginItems(group.selectable, rule ?? null),
                    ],
                    onSelect: (id) =>
                      void save(
                        environment.environmentId,
                        environment.serverConfig.settings,
                        (latest) => account.patch(latest, id === DEFAULT ? null : id),
                      ),
                  },
                })}
          />
        );
      })}
    </GroupedSection>
  );
}
