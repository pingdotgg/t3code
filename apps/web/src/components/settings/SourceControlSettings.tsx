import { useAtomValue } from "@effect/atom-react";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlProviderDiscoveryItem } from "@t3tools/contracts/sourceControl";
import { useLocation } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T, useGT, useMessages, Var } from "gt-react";
import { Fragment, useState } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { sourceControlIcon } from "~/sourceControlPresentation";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { ConnectMenu } from "./ConnectMenu";
import { InlineCodeText } from "./InlineCodeText";
import { IssueTrackerSettings } from "./IssueTrackerSettings";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { useSettingsDetail, useSettingsListReturn } from "./SettingsDetail";
import { SETTINGS_DETAIL_ICON_CLASS_NAME, SettingsDetailHead } from "./SettingsDetailHead";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { MachineScope, useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SettingsStatusDot, type SettingsStatusTone } from "./SettingsStatusDot";
import { SourceControlAccountSettings } from "./SourceControlAccountSettings";
import { SourceControlAppSignInSettings } from "./SourceControlAppSignInSettings";
import { SourceControlHostSettings } from "./SourceControlHostSettings";
import { SourceControlTokenSettings } from "./SourceControlTokenSettings";
import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";
import { sourceControlHostSettingsSearchId, useSearchableSetting } from "./settingsSearch";

type Host = SourceControlProviderDiscoveryItem;

const HOST_SEARCH_PREFIX = "source-control-host-";
const TRACKER_PREFIX = "tracker:";

function hostIcon(kind: Host["kind"]) {
  const definition = sourceControlClients.find(kind);
  const Icon = definition && sourceControlIcon(definition);
  return Icon ? <Icon aria-hidden /> : null;
}

/** Whether the host belongs with the ones in use, rather than with the ones to set up. */
function isHostInUse(item: Host) {
  return (
    item.status === "available" &&
    (item.auth.status !== "unauthenticated" ||
      item.auth.accounts?.some((entry) => entry.authenticated) === true)
  );
}

function useHostStatus() {
  const gt = useGT();
  return (item: Host): { readonly tone: SettingsStatusTone; readonly label: string } => {
    if (item.status !== "available")
      return {
        tone: "muted",
        label: item.executable ? gt`Not installed` : gt`Not set up`,
      };
    if (item.auth.status === "authenticated")
      return {
        tone: "success",
        label: Option.isSome(item.auth.account) ? gt`Signed in as` : gt`Signed in`,
      };
    if (item.auth.status === "unknown")
      return { tone: "warning", label: gt`Could not check the sign-in` };
    return isHostInUse(item)
      ? { tone: "muted", label: gt`Turned off` }
      : { tone: "muted", label: item.executable ? gt`Not signed in` : gt`Not set up` };
  };
}

function HostAccount({ item }: { readonly item: Host }) {
  const gt = useGT();
  const account = Option.getOrNull(item.auth.account);
  return item.auth.status === "authenticated" && account !== null ? (
    <RedactedSensitiveText
      value={account}
      ariaLabel={gt`Toggle source control account visibility`}
      revealTooltip={gt`Click to reveal account`}
      hideTooltip={gt`Click to hide account`}
    />
  ) : null;
}

function HostsSkeleton() {
  return [0, 1].map((row) => (
    <div key={row} className="flex min-h-14 items-center gap-3 py-2.5">
      <Skeleton className="size-5" />
      <div className="space-y-2">
        <Skeleton className="h-3.5 w-28" />
        <Skeleton className="h-3 w-44" />
      </div>
    </div>
  ));
}

function useCodeHosts(environmentId: EnvironmentId | null) {
  const discovery = useEnvironmentQuery(
    environmentId === null
      ? null
      : sourceControlEnvironment.discovery({ environmentId, input: {} }),
    useMessages(),
  );
  // A CLI login on the server host changes nothing the client reads, so returning to the window
  // asks again. Discovery runs every hosting CLI, too costly for a timer nobody asked for.
  useLiveRefresh(
    () => {
      if (!discovery.isPending) discovery.refresh();
    },
    {
      enabled: environmentId !== null,
      key: `source-control-discovery:${environmentId}`,
      intervalMs: null,
    },
  );
  return discovery;
}

const listItemId = (environmentId: EnvironmentId | null, id: string) => `${environmentId}:${id}`;

export function SourceControlSettingsPanel() {
  const { scope, environment, connectedEnvironments, configPending, search, selectScope } =
    useSettingsScope();
  const { environments } = useEnvironments();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const mainEnvironmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;

  const [open, setOpen] = useState<{
    readonly id: string;
    /** Null when a search result opened it, which names no machine. */
    readonly machine: EnvironmentId | null;
  } | null>(null);
  // A search result names the host in the hash, and any other result needs the list back.
  const hash = useLocation({ select: (location) => location.hash.replace(/^#/, "") });
  const [seenHash, setSeenHash] = useState("");
  if (hash !== seenHash) {
    setSeenHash(hash);
    if (hash.startsWith(HOST_SEARCH_PREFIX))
      setOpen({ id: hash.slice(HOST_SEARCH_PREFIX.length), machine: null });
    else if (hash !== "") setOpen(null);
  }
  const openOn = open?.machine ?? mainEnvironmentId;
  const discovery = useCodeHosts(open === null ? null : openOn);
  const rememberList = useSettingsListReturn(open === null ? null : listItemId(openOn, open.id));
  const openItem = (machine: EnvironmentId | null, id: string) => {
    rememberList();
    setOpen({ id, machine });
  };
  const goBack = () => setOpen(null);

  const openTracker = open?.id.startsWith(TRACKER_PREFIX)
    ? open.id.slice(TRACKER_PREFIX.length)
    : null;
  const openHost =
    open !== null && openTracker === null
      ? discovery.data?.sourceControlProviders.find((item) => item.kind === open.id)
      : undefined;
  if (openHost && openOn !== null) {
    return (
      <MachineScope environmentId={openOn}>
        <SourceControlHostPage
          key={`${openOn}:${openHost.kind}`}
          item={openHost}
          environmentId={openOn}
          checking={discovery.isPending}
          onCheck={discovery.refresh}
          onBack={goBack}
        />
      </MachineScope>
    );
  }
  if (openTracker !== null && openOn !== null) {
    return (
      <SettingsPageContainer>
        <IssueTrackerSettings
          key={openOn}
          environmentId={openOn}
          openTracker={openTracker}
          onOpen={(id) => openItem(openOn, `${TRACKER_PREFIX}${id}`)}
          onBack={goBack}
        />
      </SettingsPageContainer>
    );
  }

  const machines =
    connectedEnvironments.length > 1
      ? connectedEnvironments.map((machine) => ({
          id: machine.environmentId,
          name: settingsScopeEnvironmentLabel(machine, environments),
        }))
      : [{ id: mainEnvironmentId, name: null }];
  const showHosts = !isProjectScope || hash.startsWith(HOST_SEARCH_PREFIX);
  return (
    <SettingsPageContainer>
      {showHosts
        ? machines.map((machine, index) => (
            <Fragment key={machine.id}>
              <CodeHosts
                environmentId={machine.id}
                environmentName={machine.name}
                searchTarget={index === 0}
                connected={machine.id !== null || configPending}
                onOpen={(id) => openItem(machine.id, id)}
              />
              {machine.id === null ? null : (
                <IssueTrackerSettings
                  environmentId={machine.id}
                  environmentName={machine.name}
                  searchTarget={index === 0}
                  openTracker={null}
                  onOpen={(id) => openItem(machine.id, `${TRACKER_PREFIX}${id}`)}
                  onBack={goBack}
                />
              )}
            </Fragment>
          ))
        : null}
      <SourceControlWritingSettingsSection />
      <ProjectDefaultsSettings category="source-control" />
      {showHosts ? null : (
        <SettingsNote
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => selectScope({ machine: search.machine })}
            >
              <T>Show all projects</T>
            </Button>
          }
        >
          <T>Code hosts and issue trackers are connected once for every project.</T>
        </SettingsNote>
      )}
    </SettingsPageContainer>
  );
}

function CodeHosts({
  environmentId,
  environmentName,
  searchTarget,
  connected,
  onOpen,
}: {
  readonly environmentId: EnvironmentId | null;
  /** Named only when several machines are in view, since hosts belong to one. */
  readonly environmentName: string | null;
  readonly searchTarget: boolean;
  readonly connected: boolean;
  readonly onOpen: (kind: string) => void;
}) {
  const discovery = useCodeHosts(environmentId);
  const gt = useGT();
  const m = useMessages();
  const id = useSearchableSetting()("source-control").id;
  const hostStatus = useHostStatus();
  const hosts = discovery.data?.sourceControlProviders ?? [];
  const inUse = hosts.filter(isHostInUse);
  const available = hosts.filter((item) => !isHostInUse(item));
  const git = discovery.data?.versionControlSystems.find((item) => item.kind === "git");
  const rescan = (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={discovery.refresh}
          disabled={discovery.isPending}
          aria-label={gt`Check code hosts again`}
        >
          <RefreshIcon refreshing={discovery.isPending} />
        </Button>
      }
      label={gt`Check again`}
    />
  );
  return (
    <SettingsSection
      id={searchTarget ? id : undefined}
      title={
        environmentName === null
          ? gt`Code hosts`
          : gt`Code hosts on ${{ environment: environmentName }}`
      }
      titleAction={connected ? rescan : undefined}
      headerAction={
        <ConnectMenu
          label={gt`Add code host`}
          options={available.map((item) => ({
            id: item.kind,
            name: item.label,
            icon: hostIcon(item.kind),
            onOpen: () => onOpen(item.kind),
          }))}
        />
      }
    >
      {!connected ? (
        <SettingsEmpty>
          <T>Connect a machine to see its code hosts.</T>
        </SettingsEmpty>
      ) : discovery.data === null && discovery.error !== null ? (
        <div className="py-3">
          <SettingsNote
            tone="danger"
            title={gt`Could not check this machine`}
            action={
              <Button size="sm" variant="outline" onClick={discovery.refresh}>
                <T>Try again</T>
              </Button>
            }
          >
            {discovery.error}
          </SettingsNote>
        </div>
      ) : discovery.data === null ? (
        <HostsSkeleton />
      ) : (
        <>
          {git && git.status !== "available" ? (
            <div className="py-3">
              <SettingsNote tone="warning" title={gt`Git is not installed on this machine`}>
                <InlineCodeText>{sourceControlInstallHintText(git.installHint, m)}</InlineCodeText>
              </SettingsNote>
            </div>
          ) : null}
          {inUse.map((item) => (
            <SettingsItem
              key={item.kind}
              data-settings-list-item={listItemId(environmentId, item.kind)}
              icon={hostIcon(item.kind)}
              name={item.label}
              status={hostStatus(item)}
              detail={<HostAccount item={item} />}
              onOpen={() => onOpen(item.kind)}
            />
          ))}
          {inUse.length === 0 ? (
            <SettingsEmpty>
              <T>Add a code host to open, review and merge pull requests here.</T>
            </SettingsEmpty>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function SourceControlHostPage({
  item,
  environmentId,
  checking,
  onCheck,
  onBack,
}: {
  readonly item: Host;
  readonly environmentId: EnvironmentId;
  readonly checking: boolean;
  readonly onCheck: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment } = useSettingsScope();
  const status = useHostStatus()(item);
  const offered = isSourceControlProviderOffered(
    environment?.serverConfig?.settings.offeredSourceControlProviders,
    item.kind,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save source control providers",
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  useSettingsDetail(item.label, onBack);

  const definition = sourceControlClients.find(item.kind);
  const credentials = definition?.credentials;
  const appSignIn = item.appSignIn === true ? credentials?.appSignIn : undefined;
  // Tools print more than the number, such as "gh version 2.106.0 (2026-11-25)".
  const version = Option.getOrNull(item.version)?.match(/\d+(?:\.\d+)+/)?.[0];
  const authDetail = Option.getOrNull(item.auth.detail);
  const needsCli =
    item.executable !== undefined &&
    (item.status !== "available" || (item.auth.status === "unauthenticated" && !isHostInUse(item)));
  const cliRow = needsCli ? (
    <SettingsRow
      title={credentials?.cliLabel ?? gt`Command-line tool`}
      description={
        item.status !== "available" ? (
          <InlineCodeText>{sourceControlInstallHintText(item.installHint, m)}</InlineCodeText>
        ) : credentials ? (
          <T>
            Run{" "}
            <code className="font-mono text-foreground">
              <Var>{credentials.loginCommand}</Var>
            </code>{" "}
            in a terminal on that machine.
          </T>
        ) : (
          (authDetail ?? (
            <InlineCodeText>{sourceControlInstallHintText(item.installHint, m)}</InlineCodeText>
          ))
        )
      }
      control={
        <Button size="sm" variant="outline" disabled={checking} onClick={onCheck}>
          <RefreshIcon size="sm" refreshing={checking} />
          <T>Check again</T>
        </Button>
      }
    />
  ) : null;

  return (
    <SettingsPageContainer>
      <SettingsSearchTarget
        id={sourceControlHostSettingsSearchId(item.kind)}
        className="space-y-4 outline-none"
      >
        <SettingsDetailHead
          icon={<span className={SETTINGS_DETAIL_ICON_CLASS_NAME}>{hostIcon(item.kind)}</span>}
          name={item.label}
          detail={
            <>
              <SettingsStatusDot tone={status.tone} />
              <span className="shrink-0">{status.label}</span>
              <HostAccount item={item} />
              {version ? (
                <span className="min-w-0 truncate ps-1.5 tabular-nums">
                  {item.executable
                    ? gt`${{ tool: item.executable }} ${{ version }}`
                    : gt`Version ${{ version }}`}
                </span>
              ) : null}
            </>
          }
        />
        {item.auth.status !== "authenticated" && isHostInUse(item) && authDetail ? (
          <SettingsNote tone={item.auth.status === "unknown" ? "warning" : "neutral"}>
            {authDetail}
          </SettingsNote>
        ) : null}
      </SettingsSearchTarget>

      {definition && appSignIn ? (
        <SettingsSection title={gt`Sign in`}>
          <SourceControlAppSignInSettings
            environmentId={environmentId}
            definition={definition}
            appSignIn={appSignIn}
            account={Option.getOrNull(item.auth.account)}
            onChanged={onCheck}
          />
          {cliRow}
        </SettingsSection>
      ) : cliRow ? (
        <SettingsSection title={gt`Sign in`}>{cliRow}</SettingsSection>
      ) : null}

      {definition && credentials && item.status === "available" ? (
        <SourceControlAccountSettings
          environmentId={environmentId}
          definition={definition}
          credentials={credentials}
          auth={item.auth}
          onSaved={onCheck}
        />
      ) : null}

      {definition && credentials ? (
        <SourceControlTokenSettings
          environmentId={environmentId}
          definition={definition}
          credentials={credentials}
          onSaved={onCheck}
        />
      ) : definition?.settings ? (
        <SourceControlHostSettings
          environmentId={environmentId}
          definition={{ ...definition, settings: definition.settings }}
          onSaved={onCheck}
        />
      ) : null}

      <SettingsSection title={gt`New projects`}>
        <SettingsRow
          title={gt`Offer ${{ label: item.label }}`}
          description={gt`Lists it as a place to clone from or publish to when you add a project.`}
          control={
            <Switch
              checked={offered}
              disabled={!canUpdateSettings}
              onCheckedChange={(checked) =>
                void updateSettings({
                  environmentId,
                  input: { patch: { offeredSourceControlProviders: { [item.kind]: checked } } },
                })
              }
              aria-label={gt`Offer ${{ label: item.label }} when adding or publishing a project`}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
