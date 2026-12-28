import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatStaleLimitsNotice,
} from "@t3tools/shared/usageLimitsCopy";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { memo, type ReactNode, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { UsageRoutes } from "../../routes.ts";
import {
  environmentPresentations,
  presentationsWithProvidersIgnoringCheckedAtAtom,
} from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import {
  accountHue,
  emailInitials,
  paceTickFraction,
  refillLabel,
  resetLabels,
} from "./limitLabels.ts";
import { useProviderColors } from "./usageColors.ts";
import { usageProviderKind } from "./usageProviders.ts";
import {
  environmentIdsKey,
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentsLimits,
} from "./usageLimitsRefresh.ts";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

const IDLE_ATOM = Atom.make(undefined);

/** Epoch ms floored to the minute, advancing each wall-clock minute. */
export function useNowMinuteMs(): number {
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  return Date.parse(`${minute}:00Z`);
}

export function selectPresentations<Value>(
  presentations: ReadonlyMap<EnvironmentId, Value>,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
): ReadonlyMap<EnvironmentId, Value> {
  return selectedEnvironmentIds === null
    ? presentations
    : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
}

/** While `active`, refreshes the selected environments' limits on a throttle; `refresh` forces it. */
export function useRefreshLimits(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  active: boolean,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const now = useNowMinuteMs();
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const selected = [...selectPresentations(presentations, selectedEnvironmentIds)];
  const connectedIds = selected
    .filter(([, presentation]) => presentation.connection.phase === "connected")
    .map(([environmentId]) => environmentId);
  const connectedKey = environmentIdsKey(connectedIds);
  useAtomMount(active && connectedKey !== "" ? limitsAutoRefreshSetAtom(connectedKey) : IDLE_ATOM);
  const failedIds = new Set(
    useAtomValue(limitsRefreshFailuresAtom(environmentIdsKey(selected.map(([id]) => id)))),
  );
  const failedLabels = selected
    .filter(([environmentId]) => failedIds.has(environmentId))
    .map(([, presentation]) => presentation.entry.target.label);

  const refresh = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    await refreshEnvironmentsLimits(appAtomRegistry, connectedIds).finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
  };
  return { now, refreshing, failedLabels, refresh };
}

export function accountName(account: LimitAccount, resolve: MessageResolver): string {
  if (account.displayName) return account.displayName;
  if (!account.email) return providerClients.get(account.driver)?.label ?? account.driver;
  return (
    emailInitials(account.email) || resolve(msg({ context: "fallback account name" })`Account`)
  );
}

function AccountChip(props: { readonly email: string }) {
  const hue = accountHue(props.email);
  return (
    <View
      layout={{ width: 20, height: 20, justifyContent: "center", alignItems: "center" }}
      style={{ background: `hsl(${hue}, 45%, 82%)`, cornerRadius: 10 }}
    >
      <Text fontSize={9} fontWeight="bold" color={`hsl(${hue}, 45%, 28%)`}>
        {emailInitials(props.email)}
      </Text>
    </View>
  );
}

const FILL = { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 } as const;

/** Where the window would be at an even burn rate, with a card-colored gap so it reads on any fill. */
function PaceTick(props: { readonly timeLeft: number | null; readonly notched?: boolean }) {
  const theme = useTheme();
  const fraction = paceTickFraction(props.timeLeft);
  if (fraction === null) return null;
  const mark = (
    <View
      layout={{ width: 2, flex: 1 }}
      style={{ background: theme.foreground, cornerRadius: 1 }}
    />
  );
  return (
    <View layout={{ ...FILL, flexDirection: "row" }} isUserInteractionEnabled={false}>
      {fraction > 0 ? <View layout={{ flex: fraction }} /> : null}
      {props.notched ? (
        <View layout={{ width: 6, justifyContent: "space-between" }}>
          {[0, 1].map((edge) => (
            <View
              key={edge}
              layout={{ height: 6, alignItems: "center", paddingTop: 1, paddingBottom: 1 }}
              style={{ background: theme.groupedCard }}
            >
              {mark}
            </View>
          ))}
        </View>
      ) : (
        <View
          layout={{ width: 6, alignItems: "center", paddingTop: 2, paddingBottom: 2 }}
          style={{ background: theme.groupedCard }}
        >
          {mark}
        </View>
      )}
      {fraction < 1 ? <View layout={{ flex: 1 - fraction }} /> : null}
    </View>
  );
}

function CreditCount(props: { readonly account: LimitAccount }) {
  const theme = useTheme();
  const credits = props.account.limits.resetCredits?.availableCount ?? 0;
  if (!credits) return null;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="ticket" size={13} color={theme.foreground} />
      <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
        {String(credits)}
      </Text>
    </View>
  );
}

function PoolWindowRow(props: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly label?: string | null;
  readonly heading?: ReactNode;
  readonly description?: string;
}) {
  const { pool, now } = props;
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<UsageRoutes>>();
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const refill = nextRefill
    ? refillLabel(nextRefill.member.window, now, nextRefill.restoresPercent, m)
    : null;
  const openAccount = (account: LimitAccount) =>
    navigation.push("UsageAccount", {
      accountKey: account.key,
      windowId: pool.id,
      windowKind: pool.kind,
      environmentIds: props.environmentIds,
    });

  const single = pool.columns.length === 1 ? pool.members[0] : undefined;
  const resetDetail = refill ?? (single && resetLabels(single.window, now, m)?.full);
  const summary = (
    <View layout={{ gap: 6 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {props.heading ??
          (props.label !== null ? (
            <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }} numberOfLines={0}>
              {props.label ?? pool.label}
            </Text>
          ) : null)}
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {showUsed
            ? m(msg`${{ used: usageLimitDisplayPercent(pool.remainingPercent, true) }}% used`)
            : m(msg`${{ remaining: pool.remainingPercent }}% left`)}
        </Text>
        {single ? <Icon name="chevron.right" size={12} color={theme.tertiary} /> : null}
      </View>
      {props.description ? (
        <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
          {props.description}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", gap: 4 }}>
        {pool.columns.map((member, index) => {
          if (!member.window) {
            return <View key={member.account.key} layout={{ flex: 1, height: 28 }} />;
          }
          const { account, window } = member;
          const remaining = remainingPercent(window);
          const displayed = usageLimitDisplayPercent(remaining, showUsed);
          const color = normalizeProviderAccentColor(account.accentColor) ?? props.color;
          const refillPercent = window.resetsAt
            ? Math.min(100 - remaining, member.refillPercent)
            : 0;
          const timeLeft = paceRemainingPercent(window, now);
          const fill = (
            <>
              {displayed > 0 ? (
                <View layout={{ ...FILL, flexDirection: "row" }} isUserInteractionEnabled={false}>
                  <View
                    layout={{ flex: displayed }}
                    style={{ background: color, opacity: single ? 0.85 : 0.35 }}
                  />
                  {displayed < 100 ? <View layout={{ flex: 100 - displayed }} /> : null}
                </View>
              ) : null}
              {refillPercent > 0 ? (
                <View layout={{ ...FILL, flexDirection: "row" }} isUserInteractionEnabled={false}>
                  {showUsed ? (
                    <>
                      {displayed > refillPercent ? (
                        <View layout={{ flex: displayed - refillPercent }} />
                      ) : null}
                      <View
                        layout={{ flex: refillPercent }}
                        style={{ background: color, opacity: 0.12 }}
                      />
                      {displayed < 100 ? <View layout={{ flex: 100 - displayed }} /> : null}
                    </>
                  ) : (
                    <>
                      {refillPercent < 100 ? <View layout={{ flex: 100 - refillPercent }} /> : null}
                      <View
                        layout={{ flex: refillPercent }}
                        style={{ background: color, opacity: 0.12 }}
                      />
                    </>
                  )}
                </View>
              ) : null}
              <PaceTick
                timeLeft={timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed)}
                notched={!single}
              />
            </>
          );
          if (single) {
            return (
              <View
                key={account.key}
                layout={{ flex: 1, height: 8, overflow: "hidden" }}
                style={{ background: theme.subtle, cornerRadius: 4 }}
              >
                {fill}
              </View>
            );
          }
          return (
            <Pressable
              key={account.key}
              onPress={() => openAccount(account)}
              layout={{ flex: 1, height: 28, overflow: "hidden" }}
              style={{ background: theme.subtle, cornerRadius: 6 }}
            >
              {fill}
              <View
                layout={{ ...FILL, justifyContent: "center", alignItems: "center" }}
                isUserInteractionEnabled={false}
              >
                <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                  {String(index + 1)}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      {resetDetail || pool.pace ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {refill === null ? null : (
            <Icon name="arrow.clockwise" size={12} color={theme.secondary} />
          )}
          <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }} numberOfLines={0}>
            {resetDetail ?? ""}
          </Text>
          {pool.pace ? (
            <Text fontSize={12} color={theme.secondary}>
              {m(PACE_LABEL[pool.pace])}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  if (single) {
    return (
      <Pressable onPress={() => openAccount(single.account)} layout={{ minHeight: 44 }}>
        {summary}
      </Pressable>
    );
  }

  return (
    <View layout={{ gap: 4 }}>
      {summary}
      <View>
        {pool.columns.map(({ account, window }, index) => {
          if (!window) return null;
          const color = normalizeProviderAccentColor(account.accentColor) ?? props.color;
          const reset = resetLabels(window, now, m);
          return (
            <Pressable
              key={account.key}
              onPress={() => openAccount(account)}
              layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <View
                layout={{
                  width: 20,
                  height: 20,
                  justifyContent: "center",
                  alignItems: "center",
                  overflow: "hidden",
                }}
                style={{ background: theme.subtle, cornerRadius: 6 }}
              >
                <View layout={FILL} style={{ background: color, opacity: 0.35 }} />
                <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                  {String(index + 1)}
                </Text>
              </View>
              {account.email ? <AccountChip email={account.email} /> : null}
              <Text
                fontSize={14}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flex: 1 }}
              >
                {accountName(account, m)}
              </Text>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                {`${usageLimitDisplayPercent(remainingPercent(window), showUsed)}%`}
              </Text>
              {reset ? (
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Icon name="arrow.clockwise" size={12} color={theme.secondary} />
                  <Text fontSize={12} color={theme.secondary}>
                    {reset.compact}
                  </Text>
                </View>
              ) : null}
              <CreditCount account={account} />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const CARD_SLOT_LAYOUT = { paddingTop: 12 } as const;
const EMPTY_PRESENTATIONS_ATOM = Atom.make<
  Atom.Type<typeof presentationsWithProvidersIgnoringCheckedAtAtom>
>(new Map());

export function quotaSourceBlockSignature(
  source: ReturnType<typeof collectHttpQuotaSources>[number],
  now: number,
  showUsed: boolean,
): string {
  return JSON.stringify({
    key: source.key,
    label: source.label,
    now,
    showUsed,
    quotaAccounts: source.quotaAccounts,
  });
}

export function limitPoolBlockSignature(
  pool: LimitPool,
  now: number,
  environmentIds: readonly string[] | null,
  showUsed: boolean,
): string {
  return JSON.stringify({
    driver: pool.driver,
    now,
    environmentIds,
    showUsed,
    staleNotices: pool.accounts.map((account) => formatStaleLimitsNotice(account.limits, now)),
    accounts: pool.accounts.map((account) => {
      const { checkedAt: _checkedAt, ...limits } = account.limits;
      return {
        key: account.key,
        driver: account.driver,
        displayName: account.displayName,
        email: account.email,
        plan: account.plan,
        accentColor: account.accentColor,
        environments: account.environments,
        sourceLabel: account.sourceLabel,
        redeem: account.redeem,
        limits,
      };
    }),
    windows: pool.windows.map((window) => ({
      id: window.id,
      kind: window.kind,
      label: window.label,
      remainingPercent: window.remainingPercent,
      usedPercent: window.usedPercent,
      pace: window.pace,
      paceRemainingPercent: window.paceRemainingPercent,
      columns: window.columns.map((column) =>
        column.window === null
          ? { accountKey: column.account.key, window: null }
          : {
              accountKey: column.account.key,
              window: column.window,
              refillPercent: column.refillPercent,
            },
      ),
      resets: window.resets.map((reset) => ({
        accountKey: reset.member.account.key,
        at: reset.at,
        restoresPercent: reset.restoresPercent,
        window: reset.member.window,
      })),
    })),
  });
}

function poolStaleNotices(
  pool: LimitPool,
  now: number,
  resolve: MessageResolver,
): ReadonlyArray<{ readonly key: string; readonly text: string; readonly failed: boolean }> {
  const entries = pool.accounts.flatMap((account) => {
    const text = formatStaleLimitsNotice(account.limits, now, resolve);
    return text === null
      ? []
      : [{ account, text, failed: account.limits.lastRefreshFailedAt !== undefined }];
  });
  if (entries.length === 0) return [];
  const uniqueTexts = new Set(entries.map((entry) => entry.text));
  if (
    uniqueTexts.size === 1 &&
    (pool.accounts.length === 1 || entries.length === pool.accounts.length)
  ) {
    const first = entries[0]!;
    return [{ key: first.text, text: first.text, failed: entries.some((entry) => entry.failed) }];
  }
  const seen = new Set<string>();
  const notices: Array<{ readonly key: string; readonly text: string; readonly failed: boolean }> =
    [];
  for (const entry of entries) {
    const text = `${accountName(entry.account, resolve)}: ${entry.text}`;
    if (seen.has(text)) continue;
    seen.add(text);
    notices.push({ key: entry.account.key, text, failed: entry.failed });
  }
  return notices;
}

const LimitPoolCard = memo(function LimitPoolCard(props: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
}) {
  const { pool, now, environmentIds } = props;
  const theme = useTheme();
  const colors = useProviderColors();
  const m = useMessages();
  const single = pool.accounts.length === 1 ? pool.accounts[0] : undefined;
  const label = providerClients.get(pool.driver)?.label ?? pool.driver;
  const heading = (
    <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
      <ProviderIcon driver={pool.driver} size={20} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {label}
        </Text>
        {single?.displayName && single.displayName !== label ? (
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {single.displayName}
          </Text>
        ) : null}
      </View>
      {single?.email ? <AccountChip email={single.email} /> : null}
      {single ? <CreditCount account={single} /> : null}
    </View>
  );
  const rows = displayLimitWindows(pool).map((window) => ({
    window,
    details: pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined,
  }));
  const inlineHeading = rows.length === 1 && rows[0]?.details?.label === null;
  const staleNotices = poolStaleNotices(pool, now, m);
  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{ gap: 16, padding: 16 }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        {inlineHeading ? null : <View layout={{ flexDirection: "row" }}>{heading}</View>}
        {rows.map(({ window, details }) => (
          <PoolWindowRow
            key={`${window.kind}:${window.id}`}
            pool={window}
            color={colors[usageProviderKind(pool.driver) ?? "codex"]}
            now={now}
            environmentIds={environmentIds}
            heading={inlineHeading ? heading : null}
            label={details?.label}
            description={details?.description}
          />
        ))}
        {staleNotices.length > 0 ? (
          <View layout={{ gap: 4 }}>
            {staleNotices.map((notice) => (
              <Text
                key={notice.key}
                fontSize={12}
                color={notice.failed ? theme.warningForeground : theme.secondary}
                numberOfLines={0}
              >
                {notice.text}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
});

const QuotaSourceCard = memo(function QuotaSourceCard(props: {
  readonly source: ReturnType<typeof collectHttpQuotaSources>[number];
  readonly now: number;
}) {
  const { source, now } = props;
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{ gap: 12, padding: 16 }}
        style={{ background: theme.groupedCard, cornerRadius: 24 }}
      >
        <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
          {source.label}
        </Text>
        {source.quotaAccounts?.map((account) => (
          <View key={account.id} layout={{ gap: 4 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {account.label}
            </Text>
            {account.windows.map((window) => {
              const remaining = remainingPercent(window);
              const reset = resetLabels(window, now, m);
              return (
                <View
                  key={window.id}
                  layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}
                >
                  <Text fontSize={14} color={theme.secondary} layout={{ flexShrink: 1 }}>
                    {window.label}
                  </Text>
                  <Text fontSize={14} color={theme.secondary}>
                    {`${
                      showUsed
                        ? m(msg`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`)
                        : m(msg`${{ remaining }}% left`)
                    }${reset ? ` · ${reset.compact}` : ""}`}
                  </Text>
                </View>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
});

const ExternalUsageLinkCard = memo(function ExternalUsageLinkCard(props: {
  readonly link: ReturnType<typeof collectExternalUsageLinks>[number];
}) {
  const { link } = props;
  const theme = useTheme();
  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{ gap: 8, padding: 16, borderWidth: 1 }}
        style={{ borderColor: theme.border, cornerRadius: 12 }}
      >
        <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
          {link.label}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
          {link.accounts.join(", ")}
        </Text>
        {link.message ? (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {link.message}
          </Text>
        ) : null}
        <ManageUsage url={link.url} />
      </View>
    </View>
  );
});

const LimitNoticesCard = memo(function LimitNoticesCard(props: {
  readonly notices: readonly string[];
  readonly failedLabels: readonly string[];
}) {
  const { notices, failedLabels } = props;
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 12,
          paddingBottom: 12,
          borderWidth: 1,
        }}
        style={{
          background: theme.warningBackground,
          borderColor: theme.warningBorder,
          cornerRadius: 12,
        }}
      >
        <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
        <View layout={{ flex: 1, gap: 2 }}>
          {notices.map((notice) => (
            <Text
              key={notice}
              fontSize={14}
              fontWeight="medium"
              color={theme.warningForeground}
              numberOfLines={0}
            >
              {notice}
            </Text>
          ))}
          {failedLabels.length > 0 ? (
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.warningForeground}
              numberOfLines={0}
            >
              {m(
                msg`${{ labels: failedLabels.join(", ") }} could not refresh limits. Showing the last known values.`,
              )}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
});

/**
 * Subscription limits for the selected environments as individual list blocks so each provider
 * card mounts lazily in UsageScreen's List rather than all providers inside a single cell.
 */
export function useUsageLimitBlocks(props: {
  readonly enabled: boolean;
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}): readonly { readonly key: string; readonly node: ReactNode; readonly signature: string }[] {
  const { enabled, now, failedLabels, selectedEnvironmentIds } = props;
  const theme = useTheme();
  const m = useMessages();
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const presentations = useAtomValue(
    enabled ? presentationsWithProvidersIgnoringCheckedAtAtom : EMPTY_PRESENTATIONS_ATOM,
  );
  const environmentIds = useMemo(
    () => (selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]),
    [selectedEnvironmentIds],
  );
  return useMemo(() => {
    if (!enabled) return [];
    const selected = selectPresentations(presentations, selectedEnvironmentIds);
    const pools = collectLimitPools(collectLimitAccounts(selected), now);
    const quotaSources = collectHttpQuotaSources(selected);
    const notices = collectLimitNotices(selected, m);
    const externalLinks = collectExternalUsageLinks(selected, m);
    const blocks: { readonly key: string; readonly node: ReactNode; readonly signature: string }[] =
      [];
    if (
      pools.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0
    ) {
      const emptyText =
        selected.size === 0
          ? m(msg("Select an environment to see limits."))
          : m(msg("No provider on the selected environments reports subscription limits."));
      blocks.push({
        key: "limits:empty",
        signature: `empty:${emptyText}`,
        node: (
          <View layout={CARD_SLOT_LAYOUT}>
            <Text
              fontSize={16}
              color={theme.secondary}
              textAlign="center"
              numberOfLines={0}
              layout={{ paddingTop: 48, paddingBottom: 48 }}
            >
              {emptyText}
            </Text>
          </View>
        ),
      });
      return blocks;
    }
    for (const source of quotaSources) {
      blocks.push({
        key: `limits:quota:${source.key}`,
        signature: quotaSourceBlockSignature(source, now, showUsed),
        node: <QuotaSourceCard source={source} now={now} />,
      });
    }
    for (const pool of pools) {
      blocks.push({
        key: `limits:pool:${pool.driver}`,
        signature: limitPoolBlockSignature(pool, now, environmentIds, showUsed),
        node: <LimitPoolCard pool={pool} now={now} environmentIds={environmentIds} />,
      });
    }
    for (const link of externalLinks) {
      blocks.push({
        key: `limits:link:${link.driver}:${link.url}`,
        signature: JSON.stringify(link),
        node: <ExternalUsageLinkCard link={link} />,
      });
    }
    if (notices.length > 0 || failedLabels.length > 0) {
      blocks.push({
        key: "limits:notices",
        signature: JSON.stringify([notices, failedLabels]),
        node: <LimitNoticesCard notices={notices} failedLabels={failedLabels} />,
      });
    }
    return blocks;
  }, [
    enabled,
    presentations,
    selectedEnvironmentIds,
    now,
    m,
    failedLabels,
    theme.secondary,
    environmentIds,
    showUsed,
  ]);
}

export function ManageUsage(props: { readonly url: string }) {
  const m = useMessages();
  const host = URL.canParse(props.url) ? new URL(props.url).host : props.url;
  return <OpenLink url={props.url} label={m(msg`Manage usage at ${{ host }}`)} />;
}
