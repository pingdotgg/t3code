import {
  Box,
  Button,
  Column,
  getMaterialColors,
  Image,
  Row,
  Spacer,
  Text,
} from "@expo/ui/jetpack-compose";
import {
  background,
  cornerRadius,
  fillMaxSize,
  fillMaxWidth,
  height,
  padding,
  paddingAll,
  size,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import { createWidget, type WidgetEnvironment } from "expo-widgets";

import type {
  SubscriptionUsageSnapshot as SubscriptionUsageProps,
  WidgetLimitAccount,
} from "./subscriptionUsageSnapshot";

export function SubscriptionUsage(props: SubscriptionUsageProps, environment: WidgetEnvironment) {
  "widget";
  // The widget runtime evaluates this function without the app's module scope.
  const now = Date.now();
  const mode = props.theme?.mode;
  const appearance =
    mode === "light" || mode === "dark"
      ? mode
      : environment.colorScheme === "dark"
        ? "dark"
        : "light";
  const palette = props.theme?.[appearance];
  const material = getMaterialColors({ scheme: appearance });
  const colors = palette
    ? {
        surface: palette.background,
        onSurface: palette.foreground,
        muted: palette.secondary,
        track: palette.track,
        error: palette.danger,
      }
    : {
        surface: material.surface,
        onSurface: material.onSurface,
        muted: material.onSurfaceVariant,
        track: material.surfaceVariant,
        error: material.error,
      };
  const showUsed = props.showUsed === true;
  const displayPercent = (remaining: number) =>
    Math.max(0, Math.min(100, showUsed ? 100 - remaining : remaining));
  // English until the app publishes its first snapshot in the UI language.
  const text = props.text ?? {
    refresh: "Open T3 to refresh",
    left: "left",
    used: "used",
    asOf: "As of {time}",
    tapToConnect: "Tap to connect in T3",
    moreInApp: {} as Record<string, string>,
  };
  const metricSuffix = showUsed ? (text.used ?? "used") : text.left;
  const providers = props.providers ?? [
    // oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text
    { name: "Codex", detail: "Open T3 to connect", windows: [], expiresAt: 0, totalWindows: 0 },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text
    { name: "Claude", detail: "Open T3 to connect", windows: [], expiresAt: 0, totalWindows: 0 },
  ];

  const pad = 14;
  const labelWidth = 92;
  const footer = 16;
  const widgetWidth = environment.width ?? 320;
  const widgetHeight = environment.height ?? 200;
  const contentWidth = Math.max(0, widgetWidth - pad * 2);
  const contentHeight = Math.max(0, widgetHeight - pad * 2 - footer);
  const kindOrder: Record<string, number> = { session: 0, weekly: 1 };

  type Line =
    | {
        type: "window";
        provider: string;
        color: string;
        window: SubscriptionUsageProps["providers"][number]["windows"][number];
      }
    | { type: "note"; provider: string; text: string };
  const lines: Line[] = providers.flatMap((provider): Line[] => {
    const stale =
      provider.windows.length > 0 && provider.expiresAt > 0 && now >= provider.expiresAt;
    if (stale || provider.windows.length === 0)
      return [
        {
          type: "note",
          provider: provider.name,
          text: stale ? text.refresh : provider.detail,
        },
      ];
    return [...provider.windows]
      .sort((a, b) => (kindOrder[a.kind ?? ""] ?? 2) - (kindOrder[b.kind ?? ""] ?? 2))
      .map((window) => ({
        type: "window",
        provider: provider.name,
        color: provider.colors?.[appearance] ?? colors.onSurface,
        window,
      }));
  });

  // The snapshot keeps a few windows per provider; the rest still count toward "N more".
  const dropped = providers.reduce(
    (sum, provider) =>
      lines.some((line) => line.type === "window" && line.provider === provider.name)
        ? sum + Math.max(0, (provider.totalWindows ?? 0) - provider.windows.length)
        : sum,
    0,
  );
  const slots = lines.length + (dropped > 0 ? 1 : 0);
  // Narrow widgets stack the label above a full-width bar so bars and reset badges fit without clipping.
  const narrow = contentWidth < 250;
  const stackedRow = 48;
  const wideRow = 34;
  const compactRow = 20;
  const layout: "stacked" | "wide" | "compact" = narrow
    ? slots * stackedRow <= contentHeight
      ? "stacked"
      : "compact"
    : slots * wideRow <= contentHeight
      ? "wide"
      : "compact";
  const minRow = layout === "stacked" ? stackedRow : layout === "wide" ? wideRow : compactRow;
  // Glance columns hold at most ten children, the overflow note included.
  const capacity = Math.max(1, Math.min(9, Math.floor(contentHeight / minRow)));
  const shown = slots > capacity ? lines.slice(0, capacity - 1) : lines;
  const hidden = lines.length - shown.length + dropped;
  const visibleSlots = Math.max(1, shown.length + (hidden > 0 ? 1 : 0));
  // Share spare height across rows and center short lists so tall widgets do not leave a bottom void.
  const maxRowHeight = layout === "stacked" ? 88 : layout === "wide" ? 80 : 30;
  const rowHeight = Math.min(maxRowHeight, contentHeight / visibleSlots);
  const rowBarHeight =
    layout === "stacked"
      ? rowHeight >= 68
        ? 24
        : rowHeight >= 52
          ? 20
          : 18
      : rowHeight >= 68
        ? 24
        : 20;
  const stackedSpacerHeight = rowHeight >= 52 ? 4 : 2;
  const estimateSuffixWidth = (value: string) => {
    if (!value) return 0;
    let total = 8;
    for (let i = 0; i < value.length; i += 1) {
      total += value.charCodeAt(i) > 0x2e7f ? 11 : 6.5;
    }
    return Math.ceil(total);
  };
  const stackedHeaderGap = 6;
  const showStackedLeft =
    contentWidth - 48 - estimateSuffixWidth(`${metricSuffix} ↗`) - stackedHeaderGap >= 64;

  // Rows too small for "left" or "used" show a bare percentage, so the footer names the mode. It
  // comes first because a narrow footer clips at the end.
  const footerMode =
    (layout === "compact" || (layout === "stacked" && !showStackedLeft)) &&
    shown.some((line) => line.type === "window")
      ? `% ${metricSuffix} · `
      : "";

  const low = (remaining: number) => remaining <= 10;
  const timeLeft = (account: WidgetLimitAccount) =>
    account.resetsAt && account.durationMs
      ? Math.max(0, Math.min(1, (account.resetsAt - now) / account.durationMs))
      : null;
  const paceArrow = (accounts: WidgetLimitAccount[]) => {
    const timed = accounts.flatMap((account) => {
      const left = timeLeft(account);
      return left === null || account.remaining === undefined
        ? []
        : [{ used: 100 - account.remaining, elapsed: 1 - left }];
    });
    if (timed.length === 0) return "";
    const gap = timed.reduce((sum, t) => sum + t.used - t.elapsed * 100, 0) / timed.length;
    return gap > 5 ? " ↗" : gap < -5 ? " ↘" : " →";
  };
  // Longer translations of "left" and "used" need a wider column. Every row shares it so the bars
  // stay aligned, and the bar keeps at least 110 dp.
  const estimateWideMetricWidth = (remaining: number, suffix: string) => {
    let total = `${displayPercent(remaining)}`.length * 10 + 19;
    for (let i = 0; i < suffix.length; i += 1) total += suffix.charCodeAt(i) > 0x2e7f ? 11 : 6;
    return total;
  };
  const wideLabelWidth = Math.min(
    Math.max(labelWidth, contentWidth - 118),
    Math.max(
      labelWidth,
      ...shown.map((line) =>
        line.type === "window"
          ? estimateWideMetricWidth(
              line.window.remaining,
              `${metricSuffix}${paceArrow(line.window.accounts ?? [])}`,
            )
          : 0,
      ),
    ),
  );

  const segment = (
    account: WidgetLimitAccount,
    color: string,
    segmentWidth: number,
    barHeight: number,
    labels: { name: boolean; percent: boolean; reset: boolean },
    fillWidth: boolean,
  ) => {
    const safeWidth = Math.max(0, segmentWidth);
    const frameModifiers = fillWidth
      ? [fillMaxWidth(), height(barHeight)]
      : [size(safeWidth, barHeight)];
    if (account.remaining === undefined)
      return <Spacer key={account.name} modifiers={frameModifiers} />;
    const shownPercent = displayPercent(account.remaining);
    const fill = Math.max(0, Math.min(safeWidth, (safeWidth * shownPercent) / 100));
    const refill = Math.max(
      0,
      Math.min(
        safeWidth,
        (safeWidth * Math.min(100 - account.remaining, account.refill ?? 0)) / 100,
      ),
    );
    const refillOffset = Math.max(0, fill - refill);
    const left = timeLeft(account);
    const pacePosition = left === null ? null : showUsed ? 1 - left : left;
    const tick =
      pacePosition === null || safeWidth < 5
        ? null
        : Math.max(0, Math.min(safeWidth - 5, safeWidth * pacePosition - 2.5));
    const resetPillWidth = account.reset ? account.reset.length * 5.6 + 20 : 0;
    const showReset = Boolean(labels.reset && account.reset && safeWidth >= resetPillWidth + 24);
    const showTick = tick !== null && (!showReset || tick + 5 < safeWidth - resetPillWidth - 4);
    const fullFill = fillWidth && shownPercent >= 100;
    return (
      <Box
        key={account.name}
        modifiers={[...frameModifiers, background(colors.track), cornerRadius(6)]}
      >
        {fullFill || fill > 0 ? (
          <Box
            modifiers={[
              fullFill ? fillMaxSize() : size(fill, barHeight),
              background(`${color}59`),
              cornerRadius(6),
            ]}
          />
        ) : null}
        {refill > 0 ? (
          showUsed ? (
            <Row modifiers={[fillMaxSize()]}>
              {refillOffset > 0 ? <Spacer modifiers={[width(refillOffset)]} /> : null}
              <Image
                source={{ uri: "t3_widget_hatch" }}
                tint={color}
                alpha={0.22}
                contentScale="fillBounds"
                modifiers={[size(refill, barHeight)]}
              />
            </Row>
          ) : (
            <Box contentAlignment="centerEnd" modifiers={[fillMaxSize()]}>
              <Image
                source={{ uri: "t3_widget_hatch" }}
                tint={color}
                alpha={0.22}
                contentScale="fillBounds"
                modifiers={[size(refill, barHeight)]}
              />
            </Box>
          )
        ) : null}
        {showTick ? (
          <Row modifiers={[fillMaxSize()]}>
            <Spacer modifiers={[width(tick)]} />
            <Box
              contentAlignment="center"
              modifiers={[size(5, barHeight), background(colors.surface)]}
            >
              <Box
                modifiers={[
                  size(2, Math.max(2, barHeight - 4)),
                  background(colors.onSurface),
                  cornerRadius(1),
                ]}
              />
            </Box>
          </Row>
        ) : null}
        {labels.percent ? (
          <Row verticalAlignment="center" modifiers={[fillMaxSize(), padding(6, 0, 6, 0)]}>
            {labels.name ? (
              <Text color={colors.onSurface} maxLines={1} style={{ fontSize: 10 }}>
                {`${account.name} `}
              </Text>
            ) : null}
            <Text
              color={low(account.remaining) ? colors.error : colors.onSurface}
              maxLines={1}
              style={{ fontSize: 10, fontWeight: "bold" }}
            >
              {`${shownPercent}%`}
            </Text>
          </Row>
        ) : null}
        {showReset ? (
          <Box contentAlignment="centerEnd" modifiers={[fillMaxSize(), padding(0, 0, 3, 0)]}>
            <Box modifiers={[background(colors.surface), cornerRadius(4), padding(4, 1, 4, 1)]}>
              <Text color={colors.onSurface} maxLines={1} style={{ fontSize: 9 }}>
                {`↻ ${account.reset}`}
              </Text>
            </Box>
          </Box>
        ) : null}
      </Box>
    );
  };

  const bar = (
    line: Extract<Line, { type: "window" }>,
    barWidth: number,
    barHeight: number,
    fillWidth: boolean,
  ) => {
    const fallback: WidgetLimitAccount = { name: line.provider, remaining: line.window.remaining };
    const listed = line.window.accounts ?? [];
    // Glance rows hold at most ten children: five segments and their gaps.
    const accounts = listed.length > 0 && listed.length <= 5 ? listed : [fallback];
    const safeBarWidth = Math.max(0, barWidth);
    const gap = 3;
    const segmentWidth = Math.max(
      0,
      (safeBarWidth - gap * (accounts.length - 1)) / accounts.length,
    );
    const multi = accounts.length > 1;
    if (!multi) {
      const account = accounts[0] ?? fallback;
      return segment(
        account,
        account.color ?? line.color,
        safeBarWidth,
        barHeight,
        {
          percent: false,
          name: false,
          reset: barHeight >= 16,
        },
        fillWidth,
      );
    }
    return (
      <Row modifiers={[size(safeBarWidth, barHeight)]}>
        {accounts.flatMap((account, index) => [
          index > 0 ? <Spacer key={`gap-${account.name}`} modifiers={[width(gap)]} /> : null,
          segment(
            account,
            account.color ?? line.color,
            segmentWidth,
            barHeight,
            {
              percent: barHeight >= 16 && segmentWidth >= 34,
              name: segmentWidth >= 76,
              reset: false,
            },
            false,
          ),
        ])}
      </Row>
    );
  };

  const percentText = (remaining: number, fontSize: number) => (
    <Text
      color={low(remaining) ? colors.error : colors.onSurface}
      maxLines={1}
      style={{ fontSize, fontWeight: "bold" }}
    >
      {`${displayPercent(remaining)}%`}
    </Text>
  );

  const row = (line: Line) => {
    const label = `${line.provider} ${line.type === "window" ? line.window.label : ""}`.trim();
    if (line.type === "note")
      return (
        <Row
          key={`${line.provider}-note`}
          verticalAlignment="center"
          modifiers={[fillMaxWidth(), height(rowHeight)]}
        >
          <Text color={colors.onSurface} maxLines={1} style={{ fontSize: 11 }}>
            {`${line.provider}  `}
          </Text>
          <Text color={colors.muted} maxLines={1} style={{ fontSize: 11 }}>
            {line.text}
          </Text>
        </Row>
      );
    if (layout === "compact") {
      const compactGap = 4;
      const percentWidth = 40;
      const compactLabelWidth = Math.min(labelWidth, Math.floor(contentWidth * 0.45));
      return (
        <Row key={label} verticalAlignment="center" modifiers={[fillMaxWidth(), height(rowHeight)]}>
          <Text
            color={colors.muted}
            maxLines={1}
            style={{ fontSize: 10 }}
            modifiers={[width(compactLabelWidth)]}
          >
            {label}
          </Text>
          <Spacer modifiers={[width(compactGap)]} />
          {bar(line, contentWidth - compactLabelWidth - compactGap - percentWidth, 6, false)}
          <Box contentAlignment="centerEnd" modifiers={[width(percentWidth)]}>
            {percentText(line.window.remaining, 10)}
          </Box>
        </Row>
      );
    }
    if (layout === "stacked") {
      const arrow = paceArrow(line.window.accounts ?? []);
      const suffix = showStackedLeft ? `${metricSuffix}${arrow}` : arrow.trim();
      const metricWidth =
        `${displayPercent(line.window.remaining)}%`.length * 10 + 8 + estimateSuffixWidth(suffix);
      const stackedLabelWidth = Math.max(0, contentWidth - metricWidth - stackedHeaderGap);
      return (
        <Column
          key={label}
          verticalAlignment="center"
          modifiers={[fillMaxWidth(), height(rowHeight)]}
        >
          <Row verticalAlignment="center" modifiers={[fillMaxWidth()]}>
            <Text
              color={colors.muted}
              maxLines={1}
              style={{ fontSize: 11 }}
              modifiers={[width(stackedLabelWidth)]}
            >
              {label}
            </Text>
            <Spacer modifiers={[width(stackedHeaderGap)]} />
            <Box contentAlignment="centerEnd" modifiers={[fillMaxWidth()]}>
              <Row verticalAlignment="bottom">
                {percentText(line.window.remaining, 15)}
                {suffix ? (
                  <Text
                    color={colors.muted}
                    maxLines={1}
                    style={{ fontSize: 10 }}
                    modifiers={[padding(3, 0, 0, 2)]}
                  >
                    {suffix}
                  </Text>
                ) : null}
              </Row>
            </Box>
          </Row>
          <Spacer modifiers={[height(stackedSpacerHeight)]} />
          {bar(line, contentWidth, rowBarHeight, true)}
        </Column>
      );
    }
    return (
      <Row key={label} verticalAlignment="center" modifiers={[fillMaxWidth(), height(rowHeight)]}>
        <Column modifiers={[width(wideLabelWidth)]}>
          <Text color={colors.muted} maxLines={1} style={{ fontSize: 10 }}>
            {label}
          </Text>
          <Row verticalAlignment="bottom">
            {percentText(line.window.remaining, 18)}
            <Text
              color={colors.muted}
              maxLines={1}
              style={{ fontSize: 10 }}
              modifiers={[padding(3, 0, 0, 3)]}
            >
              {`${metricSuffix}${paceArrow(line.window.accounts ?? [])}`}
            </Text>
          </Row>
        </Column>
        <Spacer modifiers={[width(8)]} />
        {bar(line, contentWidth - wideLabelWidth - 8, rowBarHeight, true)}
      </Row>
    );
  };

  return (
    // Android lacks widgetURL; one card Button routes taps to the app listener opening props.url.
    <Button
      colors={{ containerColor: colors.surface }}
      modifiers={[fillMaxSize()]}
      onClick={() => {}}
    >
      <Column modifiers={[fillMaxSize(), paddingAll(pad)]}>
        <Column verticalAlignment="center" modifiers={[fillMaxWidth(), height(contentHeight)]}>
          {shown.map(row)}
          {hidden > 0 ? (
            <Text color={colors.muted} maxLines={1} style={{ fontSize: 10 }}>
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- widget fallback until the app publishes translated text */}
              {text.moreInApp[String(hidden)] ?? `${hidden} more in T3`}
            </Text>
          ) : null}
        </Column>
        <Text
          color={colors.muted}
          maxLines={1}
          style={{ fontSize: 10 }}
          modifiers={[height(footer)]}
        >
          {props.checkedAt
            ? `${footerMode}${text.asOf.replace(
                "{time}",
                new Date(props.checkedAt).toLocaleString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                  month: "short",
                  day: "numeric",
                }),
              )}`
            : text.tapToConnect}
        </Text>
      </Column>
    </Button>
  );
}

export default createWidget("SubscriptionUsage", SubscriptionUsage);
