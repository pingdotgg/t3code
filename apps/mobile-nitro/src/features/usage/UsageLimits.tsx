import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitAccount,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  groupDisplayLimitWindows,
} from "@t3tools/shared/usageLimitsCopy";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState, useSyncExternalStore } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { UsageRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";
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
  refreshEnvironmentLimits,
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
    await Promise.all(
      connectedIds.map((environmentId) => refreshEnvironmentLimits(appAtomRegistry, environmentId)),
    ).finally(() => {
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
function PaceTick(props: { readonly timeLeft: number | null }) {
  const theme = useTheme();
  const fraction = paceTickFraction(props.timeLeft);
  if (fraction === null) return null;
  return (
    <View layout={{ ...FILL, flexDirection: "row" }} isUserInteractionEnabled={false}>
      <View layout={{ flex: fraction }} />
      <View
        layout={{ width: 6, alignItems: "center", paddingTop: 2, paddingBottom: 2 }}
        style={{ background: theme.groupedCard }}
      >
        <View
          layout={{ width: 2, flex: 1 }}
          style={{ background: theme.foreground, cornerRadius: 1 }}
        />
      </View>
      <View layout={{ flex: 1 - fraction }} />
    </View>
  );
}

function PoolWindowCard(props: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly label?: string | null;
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

  return (
    <View
      layout={{ gap: 12, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
    >
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          {props.label === null ? null : (
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {props.label ?? pool.label}
            </Text>
          )}
          <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
            <Text fontSize={30} fontWeight="bold" color={theme.foreground}>
              {`${usageLimitDisplayPercent(pool.remainingPercent, showUsed)}%`}
            </Text>
            <Text fontSize={14} color={theme.secondary}>
              {showUsed
                ? m(msg({ context: "follows a bold percentage, as in 40% used" })`used`)
                : m(msg({ context: "follows a bold percentage, as in 40% left" })`left`)}
            </Text>
          </View>
        </View>
        {pool.pace ? (
          <Text fontSize={12} color={theme.tertiary}>
            {m(PACE_LABEL[pool.pace])}
          </Text>
        ) : null}
      </View>
      {props.description ? (
        <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
          {props.description}
        </Text>
      ) : null}
      {refill ? (
        <Text fontSize={12} color={theme.secondary}>
          {refill}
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
          return (
            <Pressable
              key={account.key}
              onPress={() => openAccount(account)}
              layout={{ flex: 1, height: 28, overflow: "hidden" }}
              style={{ background: theme.subtle, cornerRadius: 6 }}
            >
              <View layout={{ ...FILL, flexDirection: "row" }} isUserInteractionEnabled={false}>
                <View layout={{ flex: displayed }} style={{ background: color, opacity: 0.35 }} />
                <View layout={{ flex: 100 - displayed }} />
              </View>
              {refillPercent > 0 ? (
                <View layout={{ ...FILL, flexDirection: "row" }} isUserInteractionEnabled={false}>
                  {showUsed ? (
                    <>
                      <View layout={{ flex: Math.max(0, displayed - refillPercent) }} />
                      <View
                        layout={{ flex: refillPercent }}
                        style={{ background: color, opacity: 0.12 }}
                      />
                      <View layout={{ flex: 100 - displayed }} />
                    </>
                  ) : (
                    <>
                      <View layout={{ flex: 100 - refillPercent }} />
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
              />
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
      <View>
        {pool.columns.map(({ account, window }, index) => {
          if (!window) return null;
          const color = normalizeProviderAccentColor(account.accentColor) ?? props.color;
          const credits = account.limits.resetCredits?.availableCount ?? 0;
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
              {credits ? (
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Icon name="ticket" size={13} color={theme.foreground} />
                  <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                    {String(credits)}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function ProviderDot(props: { readonly driver: string; readonly size: number }) {
  const colors = useProviderColors();
  const kind = usageProviderKind(props.driver);
  return (
    <View
      layout={{ width: props.size, height: props.size }}
      style={{
        background: kind === null ? colors.cursor : colors[kind],
        cornerRadius: props.size / 2,
      }}
    />
  );
}

/** Subscription limits for the selected environments, pooled per provider like apps/mobile. */
export function UsageLimitsSection(props: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const { now, failedLabels, selectedEnvironmentIds } = props;
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const theme = useTheme();
  const colors = useProviderColors();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const selected = selectPresentations(presentations, selectedEnvironmentIds);
  const pools = collectLimitPools(collectLimitAccounts(selected), now);
  const quotaSources = collectHttpQuotaSources(selected);
  const notices = collectLimitNotices(selected, m);
  const externalLinks = collectExternalUsageLinks(selected, m);
  const empty =
    pools.length === 0 &&
    notices.length === 0 &&
    failedLabels.length === 0 &&
    externalLinks.length === 0 &&
    quotaSources.length === 0;

  return (
    <View layout={{ gap: 24 }}>
      {empty ? (
        <Text
          fontSize={16}
          color={theme.secondary}
          textAlign="center"
          numberOfLines={0}
          layout={{ paddingTop: 48, paddingBottom: 48 }}
        >
          {selected.size === 0
            ? m(msg("Select an environment to see limits."))
            : m(msg("No provider on the selected environments reports subscription limits."))}
        </Text>
      ) : null}
      {quotaSources.map((source) => (
        <View
          key={source.key}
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
      ))}
      {pools.map((pool) => {
        const groups = groupDisplayLimitWindows(pool, m);
        const renderCard = (window: LimitPoolWindow, entryLabel: string | undefined) => {
          const details =
            pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
          return (
            <PoolWindowCard
              key={`${window.kind}:${window.id}`}
              pool={window}
              color={colors[usageProviderKind(pool.driver) ?? "codex"]}
              now={now}
              environmentIds={selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]}
              label={details !== undefined ? details.label : entryLabel}
              description={details?.description}
            />
          );
        };
        return (
          <View key={pool.driver} layout={{ gap: 12 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 4 }}>
              <ProviderDot driver={pool.driver} size={10} />
              <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                {providerClients.get(pool.driver)?.label ?? pool.driver}
              </Text>
            </View>
            {groups.map((group) =>
              group.label !== null ? (
                <View key={group.key} layout={{ gap: 8 }}>
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={theme.secondary}
                    layout={{ paddingLeft: 4 }}
                  >
                    {group.label}
                  </Text>
                  {group.windows.map(({ window, label: entryLabel }) =>
                    renderCard(window, entryLabel),
                  )}
                </View>
              ) : (
                <View key={group.key} layout={{ gap: 12 }}>
                  {group.windows.map(({ window, label: entryLabel }) =>
                    renderCard(window, entryLabel),
                  )}
                </View>
              ),
            )}
          </View>
        );
      })}
      {externalLinks.map((link) => (
        <View
          key={link.url}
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
      ))}
      {notices.length > 0 || failedLabels.length > 0 ? (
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
      ) : null}
    </View>
  );
}

export function ManageUsage(props: { readonly url: string }) {
  const m = useMessages();
  const host = URL.canParse(props.url) ? new URL(props.url).host : props.url;
  return <OpenLink url={props.url} label={m(msg`Manage usage at ${{ host }}`)} />;
}
