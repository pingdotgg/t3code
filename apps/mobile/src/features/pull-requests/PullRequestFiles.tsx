import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { changedFileTotals } from "@t3tools/client-runtime/diff-count";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { PullRequestChangeBreakdown } from "@t3tools/contracts/pullRequest";
import { msg, T, useGT, useMessages, Var, plural, part, type Msg } from "gt-react-native";
import { memo, useState } from "react";
import { View } from "react-native";
import Animated from "react-native-reanimated";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import type { ReviewParsedDiff, ReviewRenderableFile } from "../review/reviewModel";
import { PR_ROW_ENTER, PR_ROW_EXIT, PR_ROW_LAYOUT } from "./pullRequestAnimations";
import { PullRequestDiffStats, PullRequestReadStatus } from "./PullRequestPresentation";
import { PullRequestSectionHeading } from "./PullRequestSectionHeading";
import {
  pullRequestTarget,
  usePullRequestDiff,
  type PullRequestDiffParams,
  type PullRequestParams,
} from "./usePullRequestDiff";
import { usePullRequestFileFilter } from "./usePullRequestFileFilter";
import { usePullRequestFilesViewed } from "./usePullRequestFilesViewed";
import { usePullRequestReviewDraft } from "./usePullRequestReviewDraft";
import { requestPullRequestFileJump } from "./pullRequestFileJump";
import { fileDirectory, groupByDirectory } from "./pullRequestFileSections";
import type { MessageResolver } from "../../i18n/messages";

const BREAKDOWN_LABELS = {
  code: msg({ context: "kind of changed file" })`Code`,
  tests: msg({ context: "kind of changed file" })`Tests`,
  mocks: msg({ context: "kind of changed file" })`Mocks`,
  generated: msg({ context: "kind of changed file" })`Generated`,
  docs: msg({ context: "kind of changed file" })`Docs`,
} satisfies Record<keyof NonNullable<PullRequestChangeBreakdown>, string | Msg>;

function useChangedFiles(params: PullRequestDiffParams) {
  const detail = useEnvironmentQuery(composerPullRequests.detail(pullRequestTarget(params)));
  // A commit's diff is part of the pull request, so the PR's file counts and viewed state don't apply.
  const pr = params.commit ? null : detail.data;
  const terminology = sourceControlClients.get(
    (detail.data ?? params.initialSummary)?.provider,
  ).changeRequest;
  const diff = usePullRequestDiff(params, terminology);
  const viewed = usePullRequestFilesViewed(params, pr);
  const reviewDraft = usePullRequestReviewDraft(params);
  const filter = usePullRequestFileFilter(
    diff.parsed,
    viewed,
    undefined,
    reviewDraft.draft.comments.map((comment) => comment.path),
  );
  const parsed = filter.parsed;
  return {
    diff,
    filter,
    viewed,
    pr,
    terminology,
    parsed,
    loading: diff.isPending && parsed.kind === "empty" && !diff.error,
  };
}

type ChangedFiles = ReturnType<typeof useChangedFiles>;

function loadingRowCount(files: ChangedFiles) {
  return Math.min(files.pr?.changedFiles ?? 4, 6);
}

/** Files on pages not loaded yet can be tests too, so hiding tests counts only what is shown. */
function countsVisibleFiles({ filter }: ChangedFiles) {
  return filter.hideTestFiles || filter.hiddenViewedCount > 0;
}

function fileTotals(
  parsed: Extract<ReviewParsedDiff, { readonly kind: "files" }>,
  files: ChangedFiles,
) {
  return changedFileTotals(parsed, countsVisibleFiles(files) ? null : files.pr);
}

function describeFiles(
  parsed: Extract<ReviewParsedDiff, { readonly kind: "files" }>,
  files: ChangedFiles,
  resolve: MessageResolver,
) {
  const { filter, viewed } = files;
  const count = fileTotals(parsed, files).changedFiles;
  return [
    countsVisibleFiles(files)
      ? resolve(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} visible file`,
              other: part`${{ count }} visible files`,
            },
          )}`,
        )
      : resolve(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} changed file`,
              other: part`${{ count }} changed files`,
            },
          )}`,
        ),
    !viewed.supported
      ? null
      : filter.hideViewedFiles
        ? resolve(
            msg`${plural(
              { count: filter.hiddenViewedCount },
              {
                one: part`${{ count: filter.hiddenViewedCount }} viewed file hidden`,
                other: part`${{ count: filter.hiddenViewedCount }} viewed files hidden`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: filter.viewedCount },
              {
                one: part`${{ count: filter.viewedCount }} viewed`,
                other: part`${{ count: filter.viewedCount }} viewed`,
              },
            )}`,
          ),
    filter.hideTestFiles
      ? resolve(
          msg`${plural(
            { count: filter.hiddenCount },
            {
              one: part`${{ count: filter.hiddenCount }} test file hidden`,
              other: part`${{ count: filter.hiddenCount }} test files hidden`,
            },
          )}`,
        )
      : resolve(msg("Test files included")),
  ]
    .filter(Boolean)
    .join(" · ");
}

// Memoized: a pull request's rows rebuild as its detail, diff and viewed reads land.
const FileRow = memo(function FileRow(props: {
  readonly file: ReviewRenderableFile;
  readonly viewed: boolean;
  /** Shown under the file name where files aren't grouped by directory. */
  readonly directory?: string;
  readonly onPress: (path: string) => void;
}) {
  const { file } = props;
  const gt = useGT();
  const values = { path: file.path, additions: file.additions, deletions: file.deletions };
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={
        props.viewed
          ? gt`View diff for ${{ path: values.path }}, ${plural(
              { additions: values.additions },
              {
                one: part`${{ additions: values.additions }} addition`,
                other: part`${{ additions: values.additions }} additions`,
              },
            )}, ${plural(
              { deletions: values.deletions },
              {
                one: part`${{ deletions: values.deletions }} deletion`,
                other: part`${{ deletions: values.deletions }} deletions`,
              },
            )}, viewed`
          : gt`View diff for ${{ path: values.path }}, ${plural(
              { additions: values.additions },
              {
                one: part`${{ additions: values.additions }} addition`,
                other: part`${{ additions: values.additions }} additions`,
              },
            )}, ${plural(
              { deletions: values.deletions },
              {
                one: part`${{ deletions: values.deletions }} deletion`,
                other: part`${{ deletions: values.deletions }} deletions`,
              },
            )}`
      }
      onPress={() => props.onPress(file.path)}
      className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle py-3 active:opacity-70"
    >
      <PierreEntryIcon kind="file" path={file.path} size={20} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="footnote" className="font-t3-medium" numberOfLines={2}>
          {file.path.split("/").at(-1)}
        </Text>
        {props.directory ? (
          <Text textRole="caption" className="text-foreground-muted" numberOfLines={1}>
            {props.directory}
          </Text>
        ) : null}
        {file.previousPath ? (
          <Text textRole="caption" className="text-foreground-muted" numberOfLines={1}>
            <T>
              Renamed from <Var>{file.previousPath}</Var>
            </T>
          </Text>
        ) : null}
      </View>
      <PullRequestDiffStats additions={file.additions} deletions={file.deletions} compact />
      {props.viewed ? (
        <SymbolView
          name="checkmark.circle.fill"
          size={18}
          tintColorClassName="accent-adaptive-emerald-600-400"
        />
      ) : null}
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
    </RowPressable>
  );
});

function FileRowSkeleton(props: { readonly index: number }) {
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle py-3"
    >
      <View className="size-5 rounded-md bg-subtle-strong" />
      <View className="flex-1 gap-2">
        <View
          className="h-3.5 rounded bg-subtle-strong"
          style={{ width: props.index % 2 ? "65%" : "80%" }}
        />
        <View className="h-2.5 w-2/5 rounded bg-subtle-strong" />
      </View>
      <View className="h-3 w-7 rounded bg-subtle-strong" />
    </View>
  );
}

function FileFilterMenu({ filter }: { readonly filter: ChangedFiles["filter"] }) {
  const gt = useGT();
  return (
    <Menu
      title={gt`Review files`}
      actions={[
        {
          id: "hide-tests",
          title: gt`Hide test files`,
          image: "line.3.horizontal.decrease",
          state: filter.hideTestFiles ? "on" : "off",
        },
        ...(filter.canHideViewedFiles
          ? [
              {
                id: "hide-viewed",
                title: gt`Hide viewed files`,
                image: "eye.slash",
                state: filter.hideViewedFiles ? ("on" as const) : ("off" as const),
              },
            ]
          : []),
      ]}
      onPressAction={({ nativeEvent }) =>
        nativeEvent.event === "hide-viewed" ? filter.toggleViewedFiles() : filter.toggle()
      }
    >
      <View pointerEvents="none">
        <IconButton
          icon="line.3.horizontal.decrease"
          accessibilityLabel={gt`Filter review files`}
          selected={filter.hideTestFiles || filter.hideViewedFiles}
        />
      </View>
    </Menu>
  );
}

function NoVisibleFiles({ files }: { readonly files: ChangedFiles }) {
  const { diff, filter, parsed } = files;
  const gt = useGT();
  if (parsed.kind === "files" && parsed.files.length === 0 && filter.hiddenViewedCount > 0) {
    return (
      <EmptyState
        title={diff.nextCursor ? gt`No unviewed files loaded yet` : gt`All files are hidden`}
        detail={gt`Viewed files are hidden from this review.`}
        action={
          <Button label={gt`Show viewed files`} tone="contrast" onPress={filter.showViewedFiles} />
        }
        variant="plain"
      />
    );
  }
  if (parsed.kind === "files") {
    return parsed.files.length === 0 && filter.hiddenCount > 0 ? (
      <EmptyState
        title={diff.nextCursor ? gt`No non-test files loaded yet` : gt`Only test files changed`}
        detail={gt`Test files are hidden from this review.`}
        action={<Button label={gt`Show test files`} tone="contrast" onPress={filter.showAll} />}
        variant="plain"
      />
    ) : null;
  }
  return !diff.isPending && !diff.error ? (
    <Text textRole="footnote" className="py-6 text-foreground-muted">
      <T>No text changes available.</T>
    </Text>
  ) : null;
}

function FilesFooter({ files }: { readonly files: ChangedFiles }) {
  const { diff, viewed, parsed } = files;
  const gt = useGT();
  return (
    <>
      {diff.nextCursor ? (
        <Button
          label={diff.error ? gt`Retry loading files` : gt`Load more files`}
          tone="secondary"
          onPress={diff.error ? diff.retry : diff.loadMore}
          loading={diff.isPending}
          fullWidth
        />
      ) : null}
      {viewed.error ? (
        <Text textRole="label" className="py-2 text-danger-foreground">
          {viewed.error}
        </Text>
      ) : null}
      {parsed.kind === "files" && parsed.notice ? (
        <Text textRole="label" className="py-4 text-foreground-muted">
          {parsed.notice}
        </Text>
      ) : null}
    </>
  );
}

function ChangeBreakdownLine(props: {
  readonly breakdown: NonNullable<PullRequestChangeBreakdown>;
}) {
  const m = useMessages();
  const parts = (Object.keys(BREAKDOWN_LABELS) as Array<keyof typeof BREAKDOWN_LABELS>).flatMap(
    (kind) => {
      const { additions, deletions } = props.breakdown[kind];
      return additions === 0 && deletions === 0
        ? []
        : [
            `${m(BREAKDOWN_LABELS[kind])} +${additions.toLocaleString()} −${deletions.toLocaleString()}`,
          ];
    },
  );
  return (
    <Text textRole="caption" className="tabular-nums text-foreground-muted" numberOfLines={2}>
      {parts.join(" · ")}
    </Text>
  );
}

/**
 * The changed-files section of the pull request overview. The overview tab is a single list,
 * so the section supplies its header, rows, and footer instead of rendering a list of its own.
 */
export function usePullRequestFilesSection(params: PullRequestParams) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const files = useChangedFiles(params);
  const { diff, filter, viewed, pr, parsed, loading } = files;
  const breakdown = useEnvironmentQuery(
    composerPullRequests.changeBreakdown(pullRequestTarget(params)),
  ).data;
  const expected = pr ?? params.initialSummary;
  const openFile = (path: string) => navigation.navigate("PullRequestFile", { ...params, path });
  return {
    refresh: diff.refresh,
    header: (
      <>
        <PullRequestReadStatus pending={false} error={diff.error} terminology={files.terminology} />
        {loading ? (
          <View
            accessibilityLabel={gt`Loading changed files`}
            accessibilityState={{ busy: true }}
            className="min-h-17 flex-row items-center gap-2 py-3"
          >
            <View className="min-w-0 flex-1 gap-1">
              <PullRequestSectionHeading>
                <T>Changed files</T>
              </PullRequestSectionHeading>
              {pr ? (
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`${plural(
                    { count: pr.changedFiles },
                    {
                      one: part`${{ count: pr.changedFiles }} file`,
                      other: part`${{ count: pr.changedFiles }} files`,
                    },
                  )}`}
                </Text>
              ) : (
                <View className="h-2.5 w-28 rounded bg-subtle-strong" />
              )}
            </View>
            {expected?.additions !== undefined && expected.deletions !== undefined ? (
              <PullRequestDiffStats
                additions={expected.additions}
                deletions={expected.deletions}
                compact
              />
            ) : null}
            <View className="size-11 items-center justify-center opacity-40">
              <SymbolView
                name="line.3.horizontal.decrease"
                size={20}
                tintColorClassName="accent-icon-muted"
              />
            </View>
          </View>
        ) : parsed.kind === "files" ? (
          <View className="min-h-17 flex-row items-center gap-2 py-3">
            <View className="min-w-0 flex-1 gap-1">
              <PullRequestSectionHeading>
                <T>Changed files</T>
              </PullRequestSectionHeading>
              <Text textRole="caption" className="text-foreground-muted">
                {describeFiles(parsed, files, m)}
              </Text>
              {breakdown ? <ChangeBreakdownLine breakdown={breakdown} /> : null}
            </View>
            <PullRequestDiffStats {...fileTotals(parsed, files)} compact />
            <FileFilterMenu filter={filter} />
          </View>
        ) : null}
        <NoVisibleFiles files={files} />
      </>
    ),
    rows: loading
      ? Array.from({ length: loadingRowCount(files) }, (_, index) => ({
          key: `loading-file:${index}`,
          content: <FileRowSkeleton index={index} />,
        }))
      : (parsed.kind === "files" ? parsed.files : []).map((file) => ({
          key: file.id,
          content: (
            <FileRow
              file={file}
              directory={fileDirectory(file.path)}
              viewed={viewed.isViewed(file.path)}
              onPress={openFile}
            />
          ),
        })),
    footer: <FilesFooter files={files} />,
  };
}

function DirectoryRow(props: {
  readonly directory: string;
  readonly collapsed: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const label = props.directory || gt`Repository root`;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: !props.collapsed }}
      onPress={props.onPress}
      className="min-h-11 flex-row items-center gap-2 pt-4 pb-2 active:opacity-70"
    >
      <SymbolView
        name={props.collapsed ? "chevron.right" : "chevron.down"}
        size={11}
        tintColorClassName="accent-icon-muted"
      />
      <SymbolView name="folder" size={16} tintColorClassName="accent-icon-muted" />
      <Text textRole="label" className="min-w-0 flex-1 text-foreground-muted" numberOfLines={2}>
        {label}
      </Text>
    </RowPressable>
  );
}

/** The `PullRequestFiles` sheet: a changed-file picker presented over a file diff. */
export function PullRequestFilesSheet({ route }: StaticScreenProps<PullRequestDiffParams>) {
  const params = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const files = useChangedFiles(params);
  const { diff, filter, viewed, parsed, loading } = files;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [animationsReady, setAnimationsReady] = useState(false);
  const toggleDirectory = (directory: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(directory)) next.add(directory);
      return next;
    });
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`Changed files`}
        subtitle={`#${params.number} · ${params.commit?.slice(0, 7) ?? params.repository}`}
        onClose={() => navigation.goBack()}
        menus={[
          {
            title: gt`Filter review files`,
            icon: "line.3.horizontal.decrease",
            items: [
              {
                id: "hide-tests",
                title: gt`Hide test files`,
                icon: "line.3.horizontal.decrease",
                selected: filter.hideTestFiles,
                onPress: filter.toggle,
              },
              ...(filter.canHideViewedFiles
                ? [
                    {
                      id: "hide-viewed",
                      title: gt`Hide viewed files`,
                      icon: "eye.slash",
                      selected: filter.hideViewedFiles,
                      onPress: filter.toggleViewedFiles,
                    },
                  ]
                : []),
            ],
          },
        ]}
      />
      <ScreenContent>
        <AnimatedLegendList
          renderScrollComponent={NativeScrollView}
          className="flex-1"
          data={parsed.kind === "files" ? groupByDirectory(parsed.files, collapsed) : []}
          keyExtractor={(item) => item.key}
          getItemType={(item) => item.kind}
          itemLayoutAnimation={PR_ROW_LAYOUT}
          onLoad={() => setAnimationsReady(true)}
          renderItem={({ item }) => (
            <Animated.View
              entering={animationsReady ? PR_ROW_ENTER : undefined}
              exiting={animationsReady ? PR_ROW_EXIT : undefined}
            >
              {item.kind === "directory" ? (
                <DirectoryRow
                  directory={item.directory}
                  collapsed={item.collapsed}
                  onPress={() => toggleDirectory(item.directory)}
                />
              ) : (
                <FileRow
                  file={item.file}
                  viewed={viewed.isViewed(item.file.path)}
                  onPress={(path) => {
                    requestPullRequestFileJump(navigation.getState()?.routes ?? [], path);
                    navigation.dispatch(
                      StackActions.popTo("PullRequestFile", { ...params, path, focus: undefined }),
                    );
                  }}
                />
              )}
            </Animated.View>
          )}
          contentInsetAdjustmentBehavior="automatic"
          recycleItems={false}
          estimatedItemSize={64}
          ListHeaderComponent={
            <>
              <PullRequestReadStatus
                pending={false}
                error={diff.error}
                terminology={files.terminology}
              />
              {parsed.kind === "files" ? (
                <View className="flex-row items-center gap-2 py-2">
                  <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
                    {describeFiles(parsed, files, m)}
                  </Text>
                  <PullRequestDiffStats {...fileTotals(parsed, files)} compact />
                </View>
              ) : null}
              <NoVisibleFiles files={files} />
            </>
          }
          ListEmptyComponent={
            loading ? (
              <View
                accessible
                accessibilityLabel={gt`Loading changed files`}
                accessibilityState={{ busy: true }}
              >
                {Array.from({ length: loadingRowCount(files) }, (_, index) => (
                  <FileRowSkeleton key={index} index={index} />
                ))}
              </View>
            ) : null
          }
          ListFooterComponent={<FilesFooter files={files} />}
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 20 }}
        />
      </ScreenContent>
    </View>
  );
}
