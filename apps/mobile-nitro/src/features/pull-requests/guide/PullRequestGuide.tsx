import type { DiffRow } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestReviewGuideStop } from "@t3tools/contracts/pullRequestReviewGuide";
import { msg, plural, part } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import { Button } from "../../../ui/Button.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { useTextScale } from "../../../ui/typography.ts";
import { ForgeMarkdown } from "../../forge/ForgeMarkdown.tsx";
import { createNativeReviewDiffTheme } from "../../review/nativeReviewDiffAdapter.ts";
import type { guideNoticeState } from "./useReviewGuide.ts";

export type GuideNotice = ReturnType<typeof guideNoticeState>;

/** apps/mobile's GuideNotice: what the guide is doing and the one action that moves it on. */
export function GuideNoticeCard(props: {
  readonly notice: GuideNotice;
  /** A guide is already shown below, so the notice is a short banner. */
  readonly compact: boolean;
  readonly canWrite: boolean;
  readonly startedAt: string | null;
  readonly onAction: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextScale();
  const { notice } = props;
  const failed = notice.kind === "failed" || notice.kind === "unavailable";
  const busy = notice.kind === "loading" || notice.kind === "writing";
  return (
    <View
      layout={{ padding: props.compact ? 16 : 20, gap: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Icon
          name={failed ? "exclamationmark.circle" : busy ? "clock" : "list.number"}
          size={19}
          color={failed ? theme.danger : theme.iconMuted}
        />
        <Text fontSize={size(16)} fontWeight="semibold" color={theme.foreground}>
          {props.compact ? notice.title : m(msg("Review guide"))}
        </Text>
      </View>
      <Text
        fontSize={size(14)}
        color={theme.muted}
        numberOfLines={0}
        layout={props.compact ? {} : { minHeight: 72 }}
      >
        {notice.description}
      </Text>
      <View
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        {props.canWrite || busy || notice.kind === "unavailable" ? (
          <Button
            label={notice.action}
            tone={props.compact ? "secondary" : "primary"}
            disabled={busy}
            onPress={props.onAction}
          />
        ) : (
          <Text fontSize={size(12)} color={theme.muted} numberOfLines={0} layout={{ flex: 1 }}>
            {notice.kind === "failed"
              ? m(msg("Reconnect or ask someone with write access to retry."))
              : m(msg("Writing a guide requires a connection and write access."))}
          </Text>
        )}
        {notice.kind === "writing" && props.startedAt !== null ? (
          <Text fontSize={size(12)} color={theme.muted}>
            {m(
              msg`Started ${{
                time: new Date(props.startedAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              }}`,
            )}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** The top of apps/mobile's GuideOutline: stop and file counts, then the first stop's summary. */
export function GuideOutlineHeader(props: {
  readonly stopCount: number;
  readonly fileCount: number;
  readonly summary: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextScale();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 20, gap: 20 }}>
      <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        <Text fontSize={size(16)} fontWeight="semibold" color={theme.foreground}>
          {m(
            msg`${plural({ count: props.stopCount }, { one: part`${{ count: props.stopCount }} stop`, other: part`${{ count: props.stopCount }} stops` })}`,
          )}
        </Text>
        <Text fontSize={size(14)} color={theme.muted}>
          {m(
            msg`${plural({ count: props.fileCount }, { one: part`through ${{ count: props.fileCount }} file`, other: part`through ${{ count: props.fileCount }} files` })}`,
          )}
        </Text>
      </View>
      {props.summary === "" ? null : <ForgeMarkdown text={props.summary} />}
    </View>
  );
}

/** One stop of apps/mobile's GuideOutline: its number on the rail, title and first file. */
export function GuideStopRow(props: {
  readonly stop: PullRequestReviewGuideStop;
  readonly position: number;
  readonly last: boolean;
  readonly paths: ReadonlyArray<string>;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextScale();
  const { stop, paths } = props;
  const filename = paths[0]?.split("/").at(-1);
  return (
    <Pressable
      onPress={props.onOpen}
      layout={{ flexDirection: "row", gap: 16, paddingLeft: 16, paddingRight: 16 }}
    >
      <View layout={{ width: 32, alignItems: "center" }}>
        <View
          layout={{
            width: 32,
            height: 32,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 16, borderColor: theme.border }}
        >
          <Text fontSize={size(14)} fontWeight="medium" color={theme.foreground}>
            {String(props.position + 1)}
          </Text>
        </View>
        {props.last ? null : (
          <View
            layout={{ width: 1, flex: 1, minHeight: 20 }}
            style={{ background: theme.borderSubtle }}
          />
        )}
      </View>
      <View layout={{ flex: 1, gap: 8, paddingTop: 2, paddingBottom: 28 }}>
        <Text fontSize={size(16)} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
          {stop.title}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {stop.attention ? <Icon name="eye" size={14} color={theme.warningForeground} /> : null}
          <Text
            fontSize={size(12)}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {`${filename ?? m(msg({ context: "guide stop with no file" })`Context`)}${paths.length > 1 ? ` +${paths.length - 1}` : ""}`}
          </Text>
        </View>
      </View>
      <View layout={{ paddingTop: 8 }}>
        <Icon name="chevron.right" size={12} color={theme.iconMuted} />
      </View>
    </Pressable>
  );
}

export function GuideStartRow(props: {
  readonly canRewrite: boolean;
  readonly onStart: () => void;
  readonly onRewrite: () => void;
}) {
  const m = useMessages();
  return (
    <View
      layout={{
        flexDirection: "row",
        justifyContent: "flex-end",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingBottom: 16,
      }}
    >
      {props.canRewrite ? (
        <Button
          label={m(msg("Rewrite guide"))}
          tone="text"
          icon="arrow.clockwise"
          onPress={props.onRewrite}
        />
      ) : null}
      <Button label={m(msg("Start tour"))} tone="text" icon="arrow.right" onPress={props.onStart} />
    </View>
  );
}

const MAX_EXCERPT_ROWS = 40;

/**
 * A few diff lines drawn as text rows, like apps/mobile's ReviewGuideExcerpt without the native
 * diff surface: excerpts are short, and a self-scrolling diff cannot sit inside a scroll page.
 */
export function CodeExcerpt(props: {
  readonly path: string;
  readonly range: string;
  readonly rows: ReadonlyArray<DiffRow>;
  readonly placeholder: string;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextScale();
  const diffTheme = createNativeReviewDiffTheme(theme, theme.appearance === "dark");
  const shown = props.rows.slice(0, MAX_EXCERPT_ROWS);
  return (
    <View
      layout={{ overflow: "hidden", borderWidth: 1 }}
      style={{
        background: diffTheme.background,
        cornerRadius: 12,
        borderColor: theme.borderSubtle,
      }}
    >
      <Pressable
        onPress={props.onOpen}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 44,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Text
          fontSize={size(12)}
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.path}
        </Text>
        <Text fontSize={size(11)} color={theme.muted}>
          {props.range}
        </Text>
        <Icon name="arrow.up.right" size={13} color={theme.iconMuted} />
      </Pressable>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      {shown.length === 0 ? (
        <Text fontSize={size(12)} color={theme.muted} numberOfLines={0} layout={{ padding: 12 }}>
          {props.placeholder}
        </Text>
      ) : (
        <View layout={{ paddingTop: 4, paddingBottom: 4 }}>
          {shown.map((row) => (
            <View
              key={`${row.hunk}:${row.kind}:${row.oldAt}:${row.newAt}`}
              layout={{ flexDirection: "row", gap: 8, paddingLeft: 8, paddingRight: 8 }}
              style={
                row.kind === "addition"
                  ? { background: diffTheme.addBackground }
                  : row.kind === "deletion"
                    ? { background: diffTheme.deleteBackground }
                    : {}
              }
            >
              <Text
                fontSize={size(12)}
                color={diffTheme.mutedText}
                layout={{ width: size(36) }}
                textAlign="end"
              >
                {String((row.kind === "deletion" ? row.oldLine : row.newLine) ?? "")}
              </Text>
              <Text
                fontSize={size(12)}
                color={diffTheme.text}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flex: 1 }}
              >
                {`${row.kind === "addition" ? "+" : row.kind === "deletion" ? "-" : " "} ${row.text}`}
              </Text>
            </View>
          ))}
          {props.rows.length > shown.length ? (
            <Text
              fontSize={size(12)}
              color={diffTheme.mutedText}
              layout={{ paddingLeft: size(36) + 16, paddingTop: 4 }}
            >
              {m(
                msg`${plural({ count: props.rows.length - shown.length }, { one: part`${{ count: props.rows.length - shown.length }} more line`, other: part`${{ count: props.rows.length - shown.length }} more lines` })}`,
              )}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}
