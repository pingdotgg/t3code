import { useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import {
  excerptRows,
  fileDiffRows,
  letterStopNotes,
  reviewGuideState,
  stepTourPosition,
  stopFilePaths,
} from "@t3tools/client-runtime/review-guide-tour";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useMemo } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { pullRequests } from "../../../state/forge.ts";
import { Icon } from "../../../ui/Icon.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ForgeChangeRequestProvider, ForgeMarkdown } from "../../forge/ForgeMarkdown.tsx";
import type { PullRequestDiffPage } from "../../review/pullRequestDiffPages.ts";
import { pullRequestTarget, usePullRequestDiff } from "../pullRequestDiff.ts";
import { usePullRequestPermissions } from "../pullRequestPermissions.ts";
import { CardGroup, CardRow, ErrorText } from "../PullRequestUI.tsx";
import { CodeExcerpt, GuideNoticeCard } from "./PullRequestGuide.tsx";
import { guideNoticeState, useReviewGuide } from "./useReviewGuide.ts";

const ATTENTION_LABELS = {
  tradeoff: msg("A tradeoff to weigh"),
  contract: msg("A contract to check"),
  product: msg("A product call"),
  risk: msg("A risk to judge"),
  accessibility: msg("An accessibility call"),
} as const;

function diffFilesByPath(pages: ReadonlyArray<PullRequestDiffPage>) {
  const files = new Map<string, FileDiffMetadata>();
  for (const page of pages) {
    try {
      for (const patch of parsePatchFiles(page.result.patch))
        for (const file of patch.files) {
          files.set(file.name, file);
          if (file.prevName) files.set(file.prevName, file);
        }
    } catch {
      // A page that does not parse leaves its excerpts on the "not in the loaded diff" note.
    }
  }
  return files;
}

/** apps/mobile's PullRequestGuideStopScreen: one stop of the review guide's tour. */
export function PullRequestGuideStopScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestGuideStop"];
  const state = useReviewGuide(params);
  const pr = AsyncResult.getOrElse(
    useAtomValue(pullRequests.detail(pullRequestTarget(params))),
    () => null,
  );
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const canReview = permissions.verdicts.length > 0 && pr?.headSha === params.guideHeadSha;
  const { guide, stale } = reviewGuideState(state.data);
  const stopCount = guide?.stops.length ?? 0;
  const position = Math.max(0, Math.min(params.position, stopCount - 1));
  const stop = guide?.stops[position];
  const diff = usePullRequestDiff(params);
  const files = useMemo(() => diffFilesByPath(diff.pages), [diff.pages]);
  const loadedPaths = new Set(
    diff.parsed.kind === "files" ? diff.parsed.files.map((file) => file.path) : [],
  );
  const missing = (stop ? stopFilePaths(stop) : []).some((path) => !loadedPaths.has(path));
  const { error: diffError, loadMore } = diff;
  // Reads the next diff page until the stop's files are in.
  useEffect(() => {
    if (state.enabled && missing && diffError === null) loadMore();
  }, [state.enabled, missing, diffError, loadMore]);
  const changedGuide =
    guide !== null &&
    (guide.headSha !== params.guideHeadSha || guide.generatedAt !== params.guideGeneratedAt);
  const notice = guideNoticeState(state, m);
  const hasNext = guide !== null && position < guide.stops.length - 1;

  const next = () => {
    if (guide !== null && hasNext)
      navigation.push("PullRequestGuideStop", {
        ...params,
        position: stepTourPosition(position, 1, guide.stops.length),
      });
    else if (canReview)
      navigation.push("PullRequestReview", {
        ...params,
        mode: "review",
        reviewedHeadSha: params.guideHeadSha,
      });
    else navigation.popTo("PullRequest", params);
  };

  const body = !state.enabled ? (
    <Text fontSize={15} color={theme.foreground}>
      {m(msg("Review guides are disabled for this server."))}
    </Text>
  ) : changedGuide ? (
    <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
      {m(msg("This guide was rewritten. Go back to start the new tour."))}
    </Text>
  ) : stop === undefined ? (
    <Text fontSize={15} color={theme.muted}>
      {state.error ?? m(msg("Loading stop…"))}
    </Text>
  ) : (
    <>
      {notice.kind === "ready" ? null : (
        <GuideNoticeCard
          key="notice"
          notice={notice}
          compact
          canWrite={state.canWrite}
          startedAt={state.data?.run?._tag === "Running" ? state.data.run.startedAt : null}
          onAction={() => (notice.kind === "unavailable" ? state.refresh() : void state.write())}
        />
      )}
      <Text
        key="title"
        fontSize={24}
        fontWeight="semibold"
        color={theme.foreground}
        numberOfLines={0}
      >
        {stop.title}
      </Text>
      {stop.summary.trim() === "" ? null : <ForgeMarkdown key="summary" text={stop.summary} />}
      {stop.attention ? (
        <View
          key="attention"
          layout={{ padding: 16, gap: 12, borderWidth: 1 }}
          style={{ background: theme.groupedCard, cornerRadius: 12, borderColor: theme.border }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="eye" size={17} color={theme.iconMuted} />
            <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
              {m(ATTENTION_LABELS[stop.attention.kind])}
            </Text>
          </View>
          <ForgeMarkdown text={stop.attention.note} />
        </View>
      ) : null}
      {stale ? (
        <Text key="stale" fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(msg("Excerpts are hidden until the guide is rewritten for the current head."))}
        </Text>
      ) : (
        stop.excerpts.map((excerpt) => {
          const file = files.get(excerpt.path);
          return (
            <View key={JSON.stringify(excerpt)} layout={{ gap: 12 }}>
              {excerpt.caption.trim() === "" ? null : <ForgeMarkdown text={excerpt.caption} />}
              <CodeExcerpt
                path={excerpt.path}
                range={`${excerpt.start}–${excerpt.end}`}
                rows={file ? excerptRows(fileDiffRows(file), excerpt) : []}
                placeholder={
                  diff.pending || (missing && diff.nextCursor !== null)
                    ? m(msg`Loading ${{ path: excerpt.path }}…`)
                    : m(
                        msg`${{ location: `${excerpt.path}:${excerpt.start}–${excerpt.end}` }} is not in the loaded diff.`,
                      )
                }
                onOpen={() =>
                  navigation.push("PullRequestDiff", {
                    ...params,
                    path: excerpt.path,
                    focus: { side: excerpt.side, start: excerpt.start, end: excerpt.end },
                  })
                }
              />
            </View>
          );
        })
      )}
      <ErrorText key="diff-error" message={diff.error} />
      {letterStopNotes(stop).lettered.length > 0 ? (
        <View key="notes" layout={{ gap: 16 }}>
          <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
            {m(msg("Notes on this stop"))}
          </Text>
          {letterStopNotes(stop).lettered.map(({ marker, note }) => (
            <View key={marker} layout={{ flexDirection: "row", gap: 12 }}>
              <View
                layout={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
                style={{ background: theme.groupedCard, cornerRadius: 8 }}
              >
                <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
                  {marker}
                </Text>
              </View>
              <View layout={{ flex: 1, gap: 8 }}>
                <Text
                  fontSize={15}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={0}
                >
                  {note.title}
                </Text>
                <Text fontSize={12} color={theme.muted}>
                  {`${note.path.split("/").at(-1)}:${note.line}`}
                </Text>
                <ForgeMarkdown text={note.body} />
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {stop.files.length > 0 ? (
        <CardGroup key="files">
          {stop.files.map((file) => (
            <CardRow
              key={file.path}
              title={file.path}
              icon="doc"
              {...(file.note ? { detail: file.note } : {})}
              onPress={() => navigation.push("PullRequestDiff", { ...params, path: file.path })}
            />
          ))}
        </CardGroup>
      ) : null}
      {stop.questions.length > 0 ? (
        <View key="questions" layout={{ gap: 12 }}>
          <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
            {m(msg("Questions to consider"))}
          </Text>
          {stop.questions.map((question) => (
            <ForgeMarkdown key={question} text={question} />
          ))}
        </View>
      ) : null}
      <View
        key="divider"
        layout={{ height: 1, marginTop: 8 }}
        style={{ background: theme.borderSubtle }}
      />
      <Pressable
        key="next"
        onPress={next}
        layout={{ flexDirection: "row", alignItems: "center", gap: 16, paddingTop: 12 }}
      >
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={12} color={theme.muted}>
            {hasNext
              ? m(msg`Next · ${{ position: position + 2 }} of ${{ total: stopCount }}`)
              : m(msg("End of guide"))}
          </Text>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} numberOfLines={2}>
            {hasNext
              ? (guide?.stops[position + 1]?.title ?? "")
              : canReview
                ? m(msg("Finish review"))
                : m(msg("Finish tour"))}
          </Text>
        </View>
        <View
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.foreground, cornerRadius: 22 }}
        >
          <Icon name={hasNext ? "arrow.right" : "checkmark"} size={20} color={theme.screen} />
        </View>
      </Pressable>
    </>
  );

  return (
    <ForgeChangeRequestProvider
      changeRequest={pr ? { provider: pr.provider, url: pr.url } : null}
      repository={params.repository}
    >
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={{
            text: m(
              msg`Stop ${{ position: params.position + 1 }} of ${{ total: guide?.stops.length ?? "…" }}`,
            ),
            subtitle: `#${params.number} · ${params.repository}`,
          }}
        />
        <ScrollPage
          gap={20}
          paddingTop={16}
          paddingBottom={32}
          paddingHorizontal={16}
          background={theme.screen}
        >
          {body}
        </ScrollPage>
      </View>
    </ForgeChangeRequestProvider>
  );
}
