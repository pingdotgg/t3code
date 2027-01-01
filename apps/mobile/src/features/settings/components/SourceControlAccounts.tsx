import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { SourceControlProviderAuth } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { Menu } from "../../../components/ui/Menu";
import { useProjects } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import type { ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { queueSettingsSave } from "../useSettingsWriter";
import { MatrixListRow, type MatrixNote } from "./EnvironmentMatrix";
import { saveFailure } from "./SourceControlProvidersSection";

/** Logins can't contain spaces, so this never names one. */
const DEFAULT = "default login";

type HostChoice = HostAccountSettings["choice"];
type AccountChange = ReturnType<Parameters<typeof hostAccountsUpdate>[3]>;

function useAccountSave() {
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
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
        (patch) => updateSettings({ environmentId, input: { patch } }),
      );
      setSaving(false);
      if (result._tag === "Success") return true;
      setProblem(saveFailure(result, m));
      return false;
    },
  };
}

/** A row whose whole width opens a menu. */
function MenuRow(props: {
  readonly title: string;
  readonly tone?: "action";
  readonly value?: string;
  readonly note?: MatrixNote | null;
  readonly icon?: AppSymbolName;
  readonly disabled: boolean;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
}) {
  const row = (
    <MatrixListRow
      oneLine
      title={props.title}
      note={props.note}
      disabled={props.disabled}
      {...(props.tone === undefined ? {} : { tone: props.tone })}
      {...(props.value === undefined ? {} : { value: props.value })}
      leading={
        props.icon === undefined ? undefined : (
          <SymbolView
            name={props.icon}
            size={20}
            tintColorClassName={props.tone === "action" ? "accent-primary-text" : "accent-icon"}
            type="monochrome"
          />
        )
      }
      trailing={
        <View className="min-h-11 justify-center pr-3">
          <SymbolView
            name="chevron.down"
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
          />
        </View>
      }
    />
  );
  const accessibilityLabel = [props.title, props.note?.text, props.value]
    .filter(Boolean)
    .join(", ");
  if (props.disabled) {
    return (
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ disabled: true }}
      >
        {row}
      </View>
    );
  }
  return (
    <Menu
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        className="active:opacity-60"
      >
        {row}
      </Pressable>
    </Menu>
  );
}

const loginActions = (accounts: ReadonlyArray<string>, current: string | null): MenuAction[] =>
  accounts.map((account) => ({
    id: account,
    title: account,
    state: account === current ? "on" : undefined,
  }));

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
  const gt = useGT();
  const m = useMessages();
  const { definition, credentials } = props;
  const { environmentId, serverConfig } = props.environment;
  const { hosts } = readHostCredentialSettings(serverConfig.settings, definition.kind);
  const projects = useProjects();
  const { saving, problem, save } = useAccountSave();
  const [changedHost, setChangedHost] = useState<string | null>(null);
  const entries = hostAccountSettings(
    definition,
    hosts,
    props.auth,
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => project.repositoryIdentity),
  );
  if (entries.length === 0) {
    return (
      <ListSection
        title={gt`Accounts`}
        footer={gt`Sign in with ${{ command: credentials.loginCommand }} on the server host, then scan again.`}
      >
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Scan again`}
          loading={props.scanning}
          onPress={props.onScan}
        />
      </ListSection>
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
  return entries.map((entry): ReactNode => {
    const { group, enabled, pinned } = entry;
    const { host, selectable, activeAccount } = group;
    const locked = props.disabled || saving || props.managed !== undefined;
    const active = activeAccount
      ? gt`Active ${{ cli: credentials.cliName }} login (${{ account: activeAccount }})`
      : gt`Active ${{ cli: credentials.cliName }} login`;
    const note = [hostAccountsNote(entry, credentials.cliName, m), props.managed]
      .filter(Boolean)
      .join(" ");
    return [
      <ListSection
        key={host}
        title={host}
        separated
        problem={host === changedHost ? problem : undefined}
        {...(note === "" ? {} : { footer: note })}
      >
        <ListToggleRow
          label={gt`Use this host`}
          value={enabled}
          disabled={locked}
          onValueChange={(value) => change(host, { enabled: value })}
        />
        {selectable.length === 1 ? (
          <MatrixListRow oneLine title={gt`Signed in as`} value={selectable[0]!} />
        ) : selectable.length > 1 ? (
          <MenuRow
            title={credentials.accountRules ? gt`Default account` : gt`Account`}
            value={pinned ?? activeAccount ?? active}
            disabled={locked || !enabled}
            actions={[
              { id: DEFAULT, title: active, state: pinned === null ? "on" : undefined },
              ...loginActions(selectable, pinned),
            ]}
            onSelect={(id) => change(host, { account: id === DEFAULT ? null : id })}
          />
        ) : null}
        {entry.stalePin ? (
          <ListActionRow
            label={gt`Use active login`}
            disabled={locked}
            onPress={() => change(host, { account: null })}
          />
        ) : null}
        {group.broken.map(({ account, error }) => (
          <MatrixListRow
            key={account}
            oneLine
            title={account}
            value={gt`Can't be used`}
            chevron
            onPress={() =>
              Dialog.alert(
                account,
                error ?? gt`${{ cli: credentials.cliName }} reports this login as invalid.`,
              )
            }
          />
        ))}
      </ListSection>,
      entry.showOverrides ? (
        <OverridesSection
          key={`${host}:overrides`}
          entry={entry}
          title={entries.length > 1 ? gt`Overrides · ${{ host }}` : gt`Overrides`}
          disabled={locked || !enabled}
          onChange={(kind, name, account) =>
            change(host, (now) => accountRuleChange(now, kind, name, account))
          }
        />
      ) : null,
    ];
  });
}

function OverridesSection(props: {
  readonly entry: HostAccountSettings;
  readonly title: string;
  readonly disabled: boolean;
  readonly onChange: (kind: "owner" | "repository", name: string, account: string | null) => void;
}) {
  const gt = useGT();
  const { entry, disabled, onChange } = props;
  const { group, choice, overrides, candidates } = entry;
  const candidateActions = (kind: "owner" | "repository", names: ReadonlyArray<string>) =>
    names.map((name) => ({ id: `${kind}:${name}`, title: name }));
  const none = candidates.owners.length + candidates.repositories.length === 0;
  return (
    <ListSection
      title={props.title}
      separated
      footer={gt`Use another login for one owner or repository.`}
    >
      {overrides.map(({ kind, name, account }) => (
        <MenuRow
          key={`${kind}:${name}`}
          icon={kind === "owner" ? "person.2" : "folder"}
          title={name}
          value={account}
          note={
            group.selectable.includes(account)
              ? null
              : { tone: "warning", text: gt`Signed out. Uses the default.` }
          }
          disabled={disabled}
          actions={[
            ...loginActions(group.selectable, account),
            { id: DEFAULT, title: gt`Remove override`, attributes: { destructive: true } },
          ]}
          onSelect={(id) => onChange(kind, name, id === DEFAULT ? null : id)}
        />
      ))}
      <MenuRow
        icon="plus"
        tone="action"
        title={gt`Add override`}
        disabled={disabled || none || group.selectable.length < 2}
        actions={[
          ...(candidates.owners.length === 0
            ? []
            : [
                {
                  id: "owners",
                  title: gt`Repository owners`,
                  subactions: candidateActions("owner", candidates.owners),
                },
              ]),
          ...(candidates.repositories.length === 0
            ? []
            : [
                {
                  id: "repositories",
                  title: gt`Repositories`,
                  subactions: candidateActions("repository", candidates.repositories),
                },
              ]),
        ]}
        onSelect={(id) => {
          const kind = id.startsWith("owner:") ? "owner" : "repository";
          const name = id.slice(kind.length + 1);
          const account = newOverrideAccount(group, choice, kind, name);
          if (account !== null) onChange(kind, name, account);
        }}
      />
    </ListSection>
  );
}

/** The selected project's own login on its forge, on every environment that has a checkout. */
export function ProjectAccountSection(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const projects = useProjects();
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
    <ListSection
      title={gt`${{ label: first.definition.label }} account`}
      separated
      problem={problem}
      footer={
        variable
          ? gt`${{ variable }} is set on the server and overrides this choice.`
          : gt`Pull requests in ${{ repository: first.repository }} use this login.`
      }
    >
      {rows.map(({ environment, account }) => {
        const { rule, stale, defaultAccount, group } = account;
        const fallback = defaultAccount
          ? gt`Default (${{ account: defaultAccount }})`
          : gt({ context: "the default login" })`Default`;
        return (
          <MenuRow
            key={environment.environmentId}
            title={rows.length > 1 ? environment.label : gt`Account`}
            value={rule === undefined || stale ? fallback : rule}
            note={stale ? { tone: "warning", text: gt`Signed out. Uses the default.` } : null}
            disabled={props.disabled || saving || !account.enabled}
            actions={[
              { id: DEFAULT, title: fallback, state: rule === undefined ? "on" : undefined },
              ...loginActions(group.selectable, rule ?? null),
            ]}
            onSelect={(id) =>
              void save(environment.environmentId, environment.serverConfig.settings, (latest) =>
                account.patch(latest, id === DEFAULT ? null : id),
              )
            }
          />
        );
      })}
    </ListSection>
  );
}
