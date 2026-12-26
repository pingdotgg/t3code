import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useAtomValue } from "@effect/atom-react";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  type LimitPool,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { moveKeyInOrder, orderBySavedKeys } from "@t3tools/shared/usageLimitLedger";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon, GripVerticalIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { ensureLocalApi } from "../../localApi";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { UsageLimitLedger } from "./UsageLimitLedger";

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      Cue cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI
      subscription login to see limits here.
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

function SortableProviderLedger({
  pool,
  now,
  showMachine,
  sortable,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly showMachine: boolean;
  readonly sortable: boolean;
}) {
  const gt = useGT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: String(pool.driver),
    disabled: !sortable,
  });
  const style: CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition,
  };
  const label =
    pool.driver === "claudeAgent"
      ? "Claude Code"
      : (providerClients.get(pool.driver)?.label ?? String(pool.driver));
  const dragHandle = sortable ? (
    <button
      type="button"
      aria-label={gt`Reorder ${{ provider: label }}`}
      className={cn(
        "-ms-1.5 flex size-6 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/provider:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset active:cursor-grabbing pointer-coarse:opacity-70",
        isDragging && "opacity-100",
      )}
      {...attributes}
      {...listeners}
    >
      <GripVerticalIcon className="size-3.5" aria-hidden="true" />
    </button>
  ) : null;

  return (
    <div ref={setNodeRef} style={style} className={cn("min-w-0", isDragging && "relative z-30")}>
      <UsageLimitLedger
        pool={pool}
        now={now}
        showMachine={showMachine}
        dragHandle={dragHandle}
        isDragging={isDragging}
      />
    </div>
  );
}

export function UsageLimitsSection({
  now: refreshedAt,
  accessPrompts,
}: {
  readonly now: number;
  readonly accessPrompts: readonly UsageAccessPrompt[];
}) {
  const now = Math.max(refreshedAt, Date.parse(`${useNowMinute()}:00Z`));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const providerOrder = useClientSettings((settings) => settings.usageLimitsProviderOrder);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const gt = useGT();
  const m = useMessages();

  const defaultPools = collectLimitPools(collectLimitAccounts(presentations), now);
  const pools = orderBySavedKeys(defaultPools, (pool) => String(pool.driver), providerOrder);
  const poolKeys = pools.map((pool) => String(pool.driver));
  const sortablePools = pools.length > 1;
  const quotaSources = collectHttpQuotaSources(presentations);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const hasBalances =
    pools.length > 0 ||
    quotaSources.some((source) =>
      source.quotaAccounts?.some((account) => account.windows.length > 0),
    );
  const prompts = hasBalances ? [] : accessPrompts;
  const notices = collectLimitNotices(presentations, m, false, prompts);

  const handleProviderDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    updateClientSettings({
      usageLimitsProviderOrder: moveKeyInOrder(
        poolKeys,
        String(event.active.id),
        String(event.over.id),
      ),
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        onDragEnd={handleProviderDragEnd}
      >
        <SortableContext items={poolKeys} strategy={verticalListSortingStrategy}>
          {pools.map((pool) => (
            <SortableProviderLedger
              key={pool.driver}
              pool={pool}
              now={now}
              showMachine={presentations.size > 1}
              sortable={sortablePools}
            />
          ))}
        </SortableContext>
      </DndContext>
      {quotaSources.map((source) => (
        <section
          key={source.key}
          className="min-w-0 rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60"
        >
          <h2 className="mb-4 text-base font-semibold tracking-tight text-foreground">
            {source.label}
          </h2>
          <div>
            {source.quotaAccounts?.map((account) => (
              <div
                key={account.id}
                className="border-t border-border/40 py-3.5 first:border-t-0 first:pt-0 last:pb-0"
              >
                <h3 className="text-sm font-medium text-foreground">{account.label}</h3>
                <div className="mt-2.5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {account.windows.map((window) => {
                    const remaining = remainingPercent(window);
                    const displayed = usageLimitDisplayPercent(remaining, showUsed);
                    const reset = formatResetsIn(window, now, m);
                    const empty = remaining === 0;
                    const low = !empty && remaining <= 15;
                    return (
                      <div key={window.id} className="flex min-w-0 flex-col gap-1.5 tabular-nums">
                        <span className="truncate text-xs font-medium text-muted-foreground">
                          {window.label}
                        </span>
                        <span
                          className={cn(
                            "text-base leading-tight font-semibold text-foreground",
                            empty && "text-destructive",
                            low && "text-warning-foreground",
                          )}
                        >
                          {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining }}% left`}
                        </span>
                        <div
                          className="relative h-1.5 rounded-full bg-foreground/8 dark:bg-foreground/10"
                          aria-hidden
                        >
                          <div
                            className={cn(
                              "absolute inset-y-0 start-0 rounded-full",
                              empty
                                ? "bg-destructive"
                                : low
                                  ? "bg-warning-foreground"
                                  : "bg-primary",
                            )}
                            style={{ width: `${displayed}%` }}
                          />
                        </div>
                        {reset && <span className="text-xs text-muted-foreground">{reset}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                {link.label}
              </h2>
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
        <p className="rounded-2xl bg-card p-6 text-center text-sm text-muted-foreground shadow-xs dark:border dark:border-border/60">
          {gt`No limits reported.`}
        </p>
      ) : null}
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
