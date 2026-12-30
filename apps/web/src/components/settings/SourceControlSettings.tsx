import { RefreshIcon } from "~/components/ui/refresh-icon";
import { ChevronDownIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { useState, type ReactNode } from "react";
import { textDirection } from "../../textDirection";
import type {
  SourceControlDiscoveryResult,
  SourceControlProviderAuth,
  SourceControlProviderDiscoveryItem,
  VcsDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import type { VcsDriverKind } from "@t3tools/contracts/vcs";
import { useSettingsScope } from "./SettingsScopeContext";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { GitIcon, JujutsuIcon, type Icon } from "../Icons";
import { IssueTrackerSettings } from "./IssueTrackerSettings";
import { SourceControlHostSettings } from "./SourceControlHostSettings";
import { SourceControlAccountSettings } from "./SourceControlAccountSettings";
import { SourceControlAppSignInSettings } from "./SourceControlAppSignInSettings";
import { SourceControlTokenSettings } from "./SourceControlTokenSettings";
import { RedactedSensitiveText, type SensitiveTextVisibility } from "./RedactedSensitiveText";
import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";
import {
  SettingsPageContainer,
  SettingsSearchTarget,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import { useSearchableSetting, sourceControlHostSettingsSearchId } from "./settingsSearch";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import {
  sourceControlClients,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import { sourceControlIcon } from "~/sourceControlPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const EMPTY_DISCOVERY_RESULT: SourceControlDiscoveryResult = {
  versionControlSystems: [],
  sourceControlProviders: [],
};

const VCS_ICONS: Partial<Record<VcsDriverKind, Icon>> = {
  git: GitIcon,
  jj: JujutsuIcon,
};

const SOURCE_CONTROL_SKELETON_ROWS = ["primary", "secondary"] as const;
function optionLabel(value: Option.Option<string>): string | null {
  return Option.getOrNull(value);
}

function isProviderDiscoveryItem(
  item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
): item is SourceControlProviderDiscoveryItem {
  return "auth" in item;
}

function isVcsNotReady(item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem): boolean {
  return !isProviderDiscoveryItem(item) && !item.implemented;
}

function authPresentation(
  auth: SourceControlProviderAuth,
  resolve: MessageResolver = mSource,
): {
  readonly label: string;
  readonly badge: "secondary" | null;
} {
  if (auth.status === "authenticated") {
    return { label: resolve(msg("Authenticated")), badge: null };
  }
  if (auth.status === "unauthenticated") {
    return { label: resolve(msg("Not authenticated")), badge: "secondary" };
  }
  return { label: resolve(msg("Status unknown")), badge: null };
}

function RedactedAccount(props: {
  readonly account: string | null;
  readonly visibility: SensitiveTextVisibility;
}) {
  const gt = useGT();
  return (
    <RedactedSensitiveText
      value={props.account}
      ariaLabel={gt`Toggle source control account visibility`}
      revealTooltip={gt`Click to reveal account`}
      hideTooltip={gt`Click to hide account`}
      visibility={props.visibility}
    />
  );
}

function itemStatusDot(item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem): string {
  if (isVcsNotReady(item)) return "bg-muted-foreground/35";
  if (isProviderDiscoveryItem(item)) {
    return item.status === "available" && item.auth.status === "authenticated"
      ? "bg-success"
      : "bg-muted-foreground/35";
  }
  if (item.status !== "available") return "bg-warning";
  return "bg-success";
}

function sourceControlItemIcon(
  item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
): ReactNode {
  const host = isProviderDiscoveryItem(item) ? sourceControlClients.find(item.kind) : undefined;
  const Icon = isProviderDiscoveryItem(item)
    ? host && sourceControlIcon(host)
    : VCS_ICONS[item.kind];
  return Icon ? <Icon className="size-4.5 text-foreground/80" aria-hidden /> : null;
}

function SourceControlItemMark({
  item,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
}) {
  const dotClassName = itemStatusDot(item);
  const icon = sourceControlItemIcon(item);

  if (!icon) {
    return <span className={cn("size-2 shrink-0 rounded-full", dotClassName)} aria-hidden />;
  }

  return (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      {icon}
      <span
        className={cn(
          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
          dotClassName,
        )}
        aria-hidden
      />
    </span>
  );
}

function itemSummary({
  item,
  auth,
  authAccount,
  accountVisibility,
  resolve,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly auth: SourceControlProviderAuth | null;
  readonly authAccount: string | null;
  readonly accountVisibility: SensitiveTextVisibility;
  readonly resolve: MessageResolver;
}) {
  const name = sourceControlProviderName(item.kind, item.label);
  const installHint = sourceControlInstallHintText(item.installHint, resolve);
  if (isVcsNotReady(item)) {
    return (
      <span>
        <T>
          Support for <Var>{name}</Var> is coming soon.
        </T>
      </span>
    );
  }

  if (item.status !== "available") {
    return (
      <span>
        <T>
          Not available on this server: <Var>{installHint}</Var>
        </T>
      </span>
    );
  }

  if (auth) {
    if (auth.status === "authenticated") {
      const authDetail = optionLabel(auth.detail);
      return (
        <>
          {authAccount ? (
            <span>
              <T>
                Authenticated as{" "}
                <Var>
                  <RedactedAccount account={authAccount} visibility={accountVisibility} />
                </Var>
              </T>
            </span>
          ) : (
            <span>
              <T>Authenticated</T>
            </span>
          )}
          {authDetail ? <span>· {authDetail}</span> : null}
        </>
      );
    }

    if (!item.executable && auth.status === "unauthenticated") {
      return (
        <span>
          <T>
            Available. <Var>{installHint}</Var>
          </T>
        </span>
      );
    }

    if (auth.status === "unauthenticated" && auth.accounts?.some((entry) => entry.authenticated)) {
      return (
        <span>
          {optionLabel(auth.detail) ?? (
            <T>
              Every <Var>{name}</Var> host is turned off.
            </T>
          )}
        </span>
      );
    }

    if (auth.status === "unauthenticated") {
      return (
        <span>
          <T>
            <Var>{name}</Var> is not authenticated on this server. Sign in or configure credentials
            using the{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">
              <Var>{item.executable}</Var>
            </code>{" "}
            tool on the server host to enable change request features.
          </T>
        </span>
      );
    }
    const authDetail = optionLabel(auth.detail);
    return (
      <span>
        <T>
          Could not verify <Var>{name}</Var>. <Var>{authDetail ?? installHint}</Var>
        </T>
      </span>
    );
  }

  return (
    <span>
      <T>Available</T>
    </span>
  );
}

function DiscoveryItemRow({
  item,
  offered,
  renderDetails,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  /** A provider's switch chooses whether the project pickers offer it; a VCS switch only reports. */
  readonly offered?: {
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly onChange: (checked: boolean) => void;
  };
  readonly renderDetails?: (summaryVisibility: SensitiveTextVisibility) => ReactNode;
}) {
  const messages = useMessages();
  const gt = useGT();
  const name = sourceControlProviderName(item.kind, item.label);
  const version = optionLabel(item.version);
  const auth = isProviderDiscoveryItem(item) ? item.auth : null;
  const authStatus = auth ? authPresentation(auth, messages) : null;
  const authAccount =
    item.status === "available" && auth?.status === "authenticated"
      ? optionLabel(auth.account)
      : null;
  const [revealedAccount, setRevealedAccount] = useState<string | null>(null);
  // Another login, or the same one signed in again, starts hidden.
  if (revealedAccount !== null && revealedAccount !== authAccount) setRevealedAccount(null);
  const accountVisibility: SensitiveTextVisibility = {
    revealed: authAccount !== null && revealedAccount === authAccount,
    onChange: (revealed) => setRevealedAccount(revealed ? authAccount : null),
  };
  const [isExpanded, setIsExpanded] = useState(false);
  const details = renderDetails?.(accountVisibility);
  const hasDetails = details !== undefined;
  const searchTargetId = useSettingsSearchTargetId();
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  const targetsThisRow = searchTargetId === sourceControlHostSettingsSearchId(item.kind);
  if (targetsThisRow && !isExpanded && seenSearchTargetId !== searchTargetId) {
    setIsExpanded(true);
  }
  if (seenSearchTargetId !== searchTargetId) setSeenSearchTargetId(searchTargetId);

  return (
    <div
      className={cn(
        "first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20",
        isVcsNotReady(item) && "opacity-80",
      )}
    >
      <div className="px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <SourceControlItemMark item={item} />
              <span className="truncate text-sm font-medium text-foreground">{name}</span>
              {version ? <code className="text-xs text-muted-foreground">{version}</code> : null}
              {isVcsNotReady(item) ? (
                <Badge variant="warning" size="sm">
                  <T>Coming Soon</T>
                </Badge>
              ) : null}
              {authStatus?.badge ? (
                <Badge variant={authStatus.badge} size="sm">
                  {authStatus.label}
                </Badge>
              ) : null}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs leading-normal text-muted-foreground/80">
              {itemSummary({ item, auth, authAccount, accountVisibility, resolve: messages })}
            </p>
          </div>
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {hasDetails ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                onClick={() => setIsExpanded((open) => !open)}
                aria-expanded={isExpanded}
                aria-label={gt`Toggle ${{ label: name }} details`}
              >
                <ChevronDownIcon
                  className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
                />
              </Button>
            ) : null}
            {offered ? (
              <SharedTooltipTrigger
                render={
                  <Switch
                    checked={offered.checked}
                    disabled={offered.disabled}
                    onCheckedChange={offered.onChange}
                    aria-label={gt`Offer ${{ label: name }} when adding or publishing a project`}
                  />
                }
                label={
                  <>
                    <T>Offer when adding or publishing a project</T>
                  </>
                }
              />
            ) : !isVcsNotReady(item) ? (
              <Switch
                checked={item.status === "available"}
                disabled
                aria-label={gt`${{ label: name }} availability`}
              />
            ) : null}
          </div>
        </div>
      </div>

      {hasDetails ? (
        <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
          <CollapsibleContent>
            <div className="px-3 pb-4 pt-1 sm:px-4">{details}</div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

function SourceControlSectionSkeleton({
  id,
  title,
  headerAction,
}: {
  readonly id?: string | undefined;
  readonly title: ReactNode;
  readonly headerAction?: ReactNode;
}) {
  return (
    <SettingsSection id={id} title={title} headerAction={headerAction}>
      {SOURCE_CONTROL_SKELETON_ROWS.map((row) => (
        <div key={row} className="first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
                  <Skeleton className="size-4.5" />
                  <Skeleton
                    shape="pill"
                    className="pointer-events-none absolute -left-0.5 -top-0.5 size-2"
                    aria-hidden
                  />
                </span>
                <Skeleton shape="pill" className="h-4 w-28" />
                <Skeleton shape="pill" className="h-5 w-14" />
              </div>
              <Skeleton shape="pill" className="h-3 w-full max-w-xs" />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Skeleton className="size-7" />
              <Skeleton shape="pill" className="h-5 w-9" />
            </div>
          </div>
        </div>
      ))}
    </SettingsSection>
  );
}

function EmptySourceControlDiscovery({
  error,
  isPending,
  onScan,
}: {
  readonly error: string | null;
  readonly isPending: boolean;
  readonly onScan: () => void;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const hasError = error !== null;

  return (
    <SettingsSection id={searchableSetting("source-control").id} title={gt`Server environment`}>
      <Empty>
        <EmptyMedia variant="icon">
          <PullRequestGlyph.pullRequest />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            {hasError ? gt`Could not scan the server environment` : gt`Nothing detected yet`}
          </EmptyTitle>
          <EmptyDescription>
            {hasError
              ? error
              : gt`Install Git on the server, add optional hosting integrations or credentials your workspace needs, then rescan.`}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" variant="outline" onClick={onScan} disabled={isPending}>
            <RefreshIcon size="sm" refreshing={isPending} />
            <T>Scan</T>
          </Button>
        </EmptyContent>
      </Empty>
    </SettingsSection>
  );
}

export function SourceControlSettingsPanel() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { scope, environment, connectedEnvironments, configPending } = useSettingsScope();

  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  const aggregate = scope.environmentIds.length !== 1 && connectedEnvironments.length > 1;
  const environmentSuffix =
    aggregate && environment ? (
      <>
        {" · "}
        <span dir={textDirection(environment.label)}>{environment.label}</span>
      </>
    ) : null;
  const discovery = useEnvironmentQuery(
    environmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId,
          input: {},
        }),
    useMessages(),
  );
  const result = discovery.data ?? EMPTY_DISCOVERY_RESULT;
  const hasVersionControlSystems = result.versionControlSystems.length > 0;
  const hasDiscoveryItems = hasVersionControlSystems || result.sourceControlProviders.length > 0;
  const isInitialScanPending = discovery.isPending && discovery.data === null;
  const handleScan = () => {
    discovery.refresh();
  };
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
  const offeredProviders = environment?.serverConfig?.settings.offeredSourceControlProviders;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save source control providers",
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const hostSettingsPanel = (
    item: SourceControlProviderDiscoveryItem,
    summaryVisibility: SensitiveTextVisibility,
  ) => {
    const definition = sourceControlClients.find(item.kind);
    if (!definition?.settings || environmentId === null) return undefined;
    const { credentials } = definition;
    if (credentials) {
      return (
        <SettingsSearchTarget id={sourceControlHostSettingsSearchId(item.kind)}>
          <div className="grid gap-6">
            {credentials.appSignIn && item.appSignIn === true ? (
              <SourceControlAppSignInSettings
                key={`sign-in-${environmentId}`}
                environmentId={environmentId}
                definition={definition}
                appSignIn={credentials.appSignIn}
                account={Option.getOrNull(item.auth.account)}
                visibility={summaryVisibility}
                onChanged={handleScan}
              />
            ) : null}
            {credentials.appSignIn && item.appSignIn === true ? (
              <div className="flex items-center gap-3 text-2xs text-muted-foreground">
                <span aria-hidden className="h-px flex-1 bg-border" />
                <T>Or use your own credentials</T>
                <span aria-hidden className="h-px flex-1 bg-border" />
              </div>
            ) : null}
            <SourceControlTokenSettings
              key={`token-${environmentId}`}
              environmentId={environmentId}
              definition={definition}
              credentials={credentials}
              onSaved={handleScan}
            />
            {item.status === "available" ? (
              <SourceControlAccountSettings
                key={environmentId}
                environmentId={environmentId}
                definition={definition}
                credentials={credentials}
                auth={item.auth}
                summaryVisibility={summaryVisibility}
                onSaved={handleScan}
              />
            ) : null}
          </div>
        </SettingsSearchTarget>
      );
    }
    return (
      <SettingsSearchTarget id={sourceControlHostSettingsSearchId(item.kind)}>
        <SourceControlHostSettings
          key={environmentId}
          environmentId={environmentId}
          definition={{ ...definition, settings: definition.settings }}
          onSaved={handleScan}
        />
      </SettingsSearchTarget>
    );
  };
  const scanButton = (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={handleScan}
          disabled={discovery.isPending}
          aria-label={gt`Rescan server environment`}
        >
          <RefreshIcon refreshing={discovery.isPending} />
        </Button>
      }
      label={
        <>
          <T>Rescan Git and hosting integrations</T>
        </>
      }
    />
  );

  return (
    <SettingsPageContainer>
      <ProjectDefaultsSettings category="source-control" />
      {environmentId === null && !configPending ? (
        <SettingsSection id={searchableSetting("source-control").id} title={gt`Server environment`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Connect an environment to inspect its version control tools and hosting integrations.
            </T>
          </p>
        </SettingsSection>
      ) : environmentId === null || isInitialScanPending ? (
        <>
          <SourceControlSectionSkeleton
            id={environmentId === null ? searchableSetting("source-control").id : undefined}
            title={
              <>
                {gt`Version Control`}
                {environmentSuffix}
              </>
            }
            headerAction={environmentId === null ? undefined : scanButton}
          />
          <SourceControlSectionSkeleton title={gt`Source control providers`} />
        </>
      ) : hasDiscoveryItems ? (
        <>
          {hasVersionControlSystems ? (
            <SettingsSection
              id={searchableSetting("source-control").id}
              title={
                <>
                  {gt`Version Control`}
                  {environmentSuffix}
                </>
              }
              headerAction={scanButton}
            >
              {result.versionControlSystems.map((item) => (
                <DiscoveryItemRow key={`vcs:${item.kind}`} item={item} />
              ))}
            </SettingsSection>
          ) : null}

          {result.sourceControlProviders.length > 0 ? (
            <SettingsSection
              id={hasVersionControlSystems ? undefined : searchableSetting("source-control").id}
              title={
                hasVersionControlSystems ? (
                  gt`Source control providers`
                ) : (
                  <>
                    {gt`Source control providers`}
                    {environmentSuffix}
                  </>
                )
              }
              headerAction={hasVersionControlSystems ? null : scanButton}
            >
              {result.sourceControlProviders.map((item) => (
                <DiscoveryItemRow
                  key={`provider:${item.kind}`}
                  item={item}
                  offered={{
                    checked: isSourceControlProviderOffered(offeredProviders, item.kind),
                    disabled: !canUpdateSettings,
                    onChange: (checked) =>
                      void updateSettings({
                        environmentId,
                        input: {
                          patch: { offeredSourceControlProviders: { [item.kind]: checked } },
                        },
                      }),
                  }}
                  renderDetails={(summaryVisibility) => hostSettingsPanel(item, summaryVisibility)}
                />
              ))}
            </SettingsSection>
          ) : null}
        </>
      ) : (
        <EmptySourceControlDiscovery
          error={discovery.error}
          isPending={discovery.isPending}
          onScan={handleScan}
        />
      )}
      {environmentId === null ? null : (
        <IssueTrackerSettings key={environmentId} environmentId={environmentId} />
      )}

      <SourceControlWritingSettingsSection />
    </SettingsPageContainer>
  );
}
