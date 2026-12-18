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
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon, GripVerticalIcon, RotateCcwIcon } from "lucide-react";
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
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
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
      className="-ms-1 flex size-5 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground/35 transition-colors group-hover/provider:text-muted-foreground hover:text-foreground focus-visible:text-foreground active:cursor-grabbing"
      {...attributes}
      {...listeners}
    >
      <GripVerticalIcon className="size-4" aria-hidden="true" />
    </button>
  ) : null;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        "min-w-0",
        isDragging &&
          "relative z-30 rounded-xl bg-background/95 shadow-md ring-1 ring-border/70 ring-inset",
      )}
    >
      <UsageLimitLedger pool={pool} now={now} showMachine={showMachine} dragHandle={dragHandle} />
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
  const accountOrder = useClientSettings((settings) => settings.usageLimitsAccountOrder);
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
  const hasCustomOrder =
    providerOrder.length > 0 || Object.values(accountOrder).some((keys) => keys.length > 0);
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
    <div className="flex min-w-0 flex-col gap-6">
      {hasCustomOrder && pools.length > 0 ? (
        <div className="flex justify-end -mb-3">
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            onClick={() =>
              updateClientSettings({
                usageLimitsProviderOrder: [],
                usageLimitsAccountOrder: {},
              })
            }
          >
            <RotateCcwIcon className="size-3" aria-hidden="true" />
            <T>Reset order</T>
          </Button>
        </div>
      ) : null}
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
