import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerProvider, UsageProviderKind } from "@t3tools/contracts";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  limitChartMembers,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatResetsIn,
  ledgerTable,
} from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon } from "lucide-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { ensureLocalApi } from "../../localApi";
import { useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
import { LimitChart } from "./LimitChart";
import { UsageLimitLedger } from "./UsageLimitLedger";
import { barColor } from "./UsageLimits";
import type { UsageLimitsView } from "./usagePagePreferences";
import { PROVIDER_PRESENTATION } from "./usageProviders";

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

export function UsageLimitsSection({
  selectedEnvironmentIds,
  hiddenProviders,
  now,
  view,
  accessPrompts,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
  readonly view: UsageLimitsView;
  readonly accessPrompts: readonly UsageAccessPrompt[];
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const hiddenDrivers = new Set<ServerProvider["driver"]>(
    [...hiddenProviders].map((provider) => PROVIDER_PRESENTATION[provider].driverKind),
  );
  const isVisible = (driver: ServerProvider["driver"]) => !hiddenDrivers.has(driver);
  const selected = new Map(
    [...presentations].flatMap(([id, presentation]) => {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
      const config = presentation.serverConfig;
      if (hiddenDrivers.size === 0 || config === null) return [[id, presentation] as const];
      return [
        [
          id,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter((provider) => isVisible(provider.driver)),
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const accounts = source.accounts.filter((account) => isVisible(account.driver));
                return accounts.length === 0 && source.accounts.length > 0
                  ? []
                  : [{ ...source, accounts }];
              }),
            },
          },
        ] as const,
      ];
    }),
  );
  return (
    <UsageLimitsPooled
      presentations={selected}
      now={now}
      view={view}
      accessPrompts={accessPrompts}
    />
  );
}

export function UsageLimitsPooled({
  presentations,
  now: refreshedAt,
  view,
  accessPrompts,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly view: UsageLimitsView;
  readonly accessPrompts: readonly UsageAccessPrompt[];
}) {
  const now = Math.max(refreshedAt, Date.parse(`${useNowMinute()}:00Z`));
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();

  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const hasBalances =
    pools.length > 0 ||
    quotaSources.some((source) =>
      source.quotaAccounts?.some((account) => account.windows.length > 0),
    );
  const prompts = hasBalances ? [] : accessPrompts;
  const notices = collectLimitNotices(presentations, m, false, prompts);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <h2 className="text-sm font-medium">{gt`Plan limits`}</h2>
      {pools.map((pool) => (
        <div key={pool.driver} className="flex min-w-0 flex-col gap-4">
          <UsageLimitLedger pool={pool} now={now} showMachine={presentations.size > 1} />
          {view === "chart" && <UsageLimitCharts pool={pool} now={now} />}
        </div>
      ))}
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-2">
          <h2 className="text-base font-semibold">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1 border-t border-border/70 py-3">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      {prompts.length > 0 ? (
        <UsageAccessQuestion prompts={prompts} />
      ) : !hasBalances && externalLinks.length === 0 && notices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt`No limits reported.`}</p>
      ) : null}
      <LimitNotices notices={notices} />
    </div>
  );
}

function UsageLimitCharts({ pool, now }: { readonly pool: LimitPool; readonly now: number }) {
  const m = useMessages();
  const charts = ledgerTable(pool, now, m).fields.flatMap(({ window, label }) => {
    const members = limitChartMembers(window);
    return members.length > 0 ? [{ key: `${window.kind}:${window.id}`, label, members }] : [];
  });
  if (charts.length === 0) return null;
  const color = barColor(pool.driver);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {charts.map(({ key, label, members }) => (
        <div key={key} className="min-w-0 space-y-2 rounded-lg border border-border/60 p-4">
          <h3 className="text-sm font-medium">{label}</h3>
          <LimitChart members={members} color={color} />
        </div>
      ))}
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
