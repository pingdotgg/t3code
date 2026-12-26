import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  type LimitPool,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon, InfoIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useLimitHistory } from "../../state/limitHistory";
import { UsageMeter } from "../chat/UsageMeter";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  ActiveSegmentPopover,
  type LimitPresentations,
  SegmentPopoverContext,
  type SegmentPayload,
} from "./UsageLimitAccount";
import { LIMIT_VIEW_BACK_MS, SimpleLimitPool, UsageLimitPool } from "./UsageLimitPool";
import { DEFAULT_LIMITS_VIEW, type UsageLimitsView } from "./usagePagePreferences";
import type { LimitUsage } from "./useLimitUsage";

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

/** A provider that already has limit bars keeps its external usage note behind an info button. */
function ExternalUsageInfo({ link }: { readonly link: ExternalUsageLink }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" aria-label={link.label} />}
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="start"
        width="md"
        padding="compact"
        aria-label={link.label}
      >
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-foreground">
            <ExternalUsageMessage link={link} />
          </p>
          <p className="break-words text-muted-foreground">{link.accounts.join(", ")}</p>
          <span className="-ms-2">
            <ManageUsageButton link={link} />
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

const NO_USAGE: LimitUsage = new Map();

export function UsageLimitsPooled({
  presentations,
  now,
  provider = null,
  usage = NO_USAGE,
  view = DEFAULT_LIMITS_VIEW,
  simple = false,
}: {
  readonly presentations: LimitPresentations;
  readonly now: number;
  /** Leaves only this one. */
  readonly provider?: LimitPool["driver"] | null;
  readonly usage?: LimitUsage;
  readonly view?: UsageLimitsView;
  /** What is left in a sentence and meters, without charts. */
  readonly simple?: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  // The picked provider can leave with its environment.
  const selected = pools.some(({ driver }) => driver === provider) ? provider : null;
  const historyOf = useLimitHistory();
  const isYoung = pools.some(({ accounts }) =>
    accounts.some(({ key, limits }) =>
      limits.windows.some(
        ({ id }) => (historyOf(key, id)[0]?.at ?? now) > now - LIMIT_VIEW_BACK_MS,
      ),
    ),
  );
  const quotaSources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );
  const shownPools = pools.filter(({ driver }) => selected === null || driver === selected);
  const asideOf = (pool: LimitPool) =>
    externalLinks
      .filter((link) => link.driver === pool.driver)
      .map((link) => <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />);
  return (
    <div className={cn("flex flex-col", simple ? "gap-6" : "gap-10")}>
      {pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {simple ? (
          shownPools.length > 0 && (
            <div className="flex flex-col">
              {shownPools.map((pool) => (
                <SimpleLimitPool
                  key={pool.driver}
                  pool={pool}
                  usage={usage.get(pool.driver) ?? []}
                  now={now}
                  aside={asideOf(pool)}
                />
              ))}
            </div>
          )
        ) : pools.length > 0 ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-8">
              {shownPools.map((pool) => (
                <UsageLimitPool
                  key={pool.driver}
                  pool={pool}
                  view={view}
                  usage={usage.get(pool.driver) ?? []}
                  now={now}
                  aside={asideOf(pool)}
                />
              ))}
            </div>
            {isYoung ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  Providers only report what is left now. Faded lines are estimated from your recent
                  activity, until enough readings are recorded here.
                </T>
              </p>
            ) : null}
          </div>
        ) : null}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              presentations={presentations}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                const evenPace = paceRemainingPercent(window, now);
                return (
                  <div
                    key={window.id}
                    className="grid gap-y-1.5 py-1 text-sm text-muted-foreground"
                  >
                    <div className="flex justify-between gap-3">
                      <span>{window.label}</span>
                      <span>
                        {showUsed
                          ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                          : gt`${{ remaining }}% left`}
                        {reset ? ` · ${reset}` : ""}
                      </span>
                    </div>
                    <span aria-hidden className="relative h-2.5 rounded-xs">
                      <UsageMeter
                        fill={usageLimitDisplayPercent(remaining, showUsed)}
                        mark={
                          evenPace === null ? null : usageLimitDisplayPercent(evenPace, showUsed)
                        }
                        track
                      />
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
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
      <LimitNotices notices={notices} />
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
