import { useAtomValue } from "@effect/atom-react";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural, part } from "gt-i18n";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  ListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { usePullRefresh } from "../../lib/usePullRefresh.ts";
import { pullRequests } from "../../state/forge.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useDiffCountColors } from "../review/useDiffColors.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import type { ReviewRenderableFile } from "../review/reviewModel.ts";
import {
  pullRequestTarget,
  usePullRequestDiff,
  usePullRequestFilesViewed,
  withoutTestFiles,
} from "./pullRequestDiff.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type Rows = {
  summary: { readonly text: string };
  directory: { readonly directory: string; readonly collapsed: boolean };
  file: {
    readonly file: ReviewRenderableFile;
    readonly viewed: boolean;
    readonly selected: boolean;
  };
  more: { readonly busy: boolean };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

type Actions = {
  readonly openFile: (path: string) => void;
  readonly toggleDirectory: (directory: string) => void;
  readonly loadMore: () => void;
};

const ActionsContext = createContext<Actions>({
  openFile: () => {},
  toggleDirectory: () => {},
  loadMore: () => {},
});

function fileDirectory(path: string) {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

function FileRow(props: Rows["file"]) {
  const theme = useTheme();
  const diffColors = useDiffCountColors();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  const { file } = props;
  return (
    <Pressable
      onPress={() => actions.openFile(file.path)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        marginLeft: 8,
        marginRight: 8,
        paddingLeft: 28,
        paddingRight: 8,
        paddingTop: 8,
        paddingBottom: 8,
      }}
      style={{
        background: props.selected ? theme.splitSelection : theme.screenClear,
        cornerRadius: 10,
        cornerCurve: "continuous",
      }}
    >
      <Icon name={fileIconName(file.path)} size={20} color={theme.iconMuted} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={15} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {file.path.split("/").at(-1) ?? file.path}
        </Text>
        {file.previousPath ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
            {m(msg`Renamed from ${{ path: file.previousPath }}`)}
          </Text>
        ) : null}
      </View>
      <Text
        fontSize={13}
        fontWeight="semibold"
        color={diffColors.added}
      >{`+${file.additions}`}</Text>
      <Text
        fontSize={13}
        fontWeight="semibold"
        color={diffColors.removed}
      >{`−${file.deletions}`}</Text>
      {props.viewed ? <Icon name="checkmark.circle.fill" size={17} color={theme.online} /> : null}
      <Icon name="chevron.right" size={12} color={theme.tertiary} />
    </Pressable>
  );
}

function DirectoryRow(props: Rows["directory"]) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  return (
    <Pressable
      onPress={() => actions.toggleDirectory(props.directory)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 16,
        paddingBottom: 6,
      }}
    >
      <Icon
        name={props.collapsed ? "chevron.right" : "chevron.down"}
        size={11}
        color={theme.tertiary}
      />
      <Icon name="folder" size={15} color={theme.secondary} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
        {props.directory || m(msg("Repository root"))}
      </Text>
    </Pressable>
  );
}

function LoadMore(props: Rows["more"]) {
  const actions = useContext(ActionsContext);
  const m = useMessages();
  return (
    <TextButton label={m(msg("Load more files"))} busy={props.busy} onPress={actions.loadMore} />
  );
}

const renderers: ListRenderers<Rows> = {
  summary: ({ item }) => <Summary text={item.data.text} />,
  directory: ({ item }) => <DirectoryRow {...item.data} />,
  file: ({ item }) => <FileRow {...item.data} />,
  more: ({ item }) => <LoadMore {...item.data} />,
  message: ({ item }) => <ListMessage {...item.data} />,
};

function Summary(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
    >
      {props.text}
    </Text>
  );
}

/**
 * The changed-files list in the inspector beside the PR and its diff. The diff steers it so pushing
 * or popping between them keeps the same list.
 */
export interface PullRequestFilesInspector {
  readonly params: DetailRoutes["PullRequest"];
  /** The diff's loaded pages, so a file the list shows is one the diff can scroll to. */
  readonly diff?: ReturnType<typeof usePullRequestDiff>;
  readonly selectedPath?: string | null;
  readonly onSelectPath?: (path: string) => void;
  readonly hideTests?: boolean;
  readonly onToggleHideTests?: () => void;
}

/** apps/mobile's PullRequestFiles: the changed files by directory, each opening the diff there. */
export function PullRequestFilesScreen(props?: { readonly inspector?: PullRequestFilesInspector }) {
  const routeParams = useRoute().params as DetailRoutes["PullRequestFiles"];
  const inspector = props?.inspector;
  const params = inspector?.params ?? routeParams;
  const detail = AsyncResult.getOrElse(
    useAtomValue(pullRequests.detail(pullRequestTarget(params))),
    () => null,
  );
  if (inspector?.diff !== undefined) {
    return (
      <PullRequestFilesScreenContent
        params={params}
        detail={detail}
        diff={inspector.diff}
        inspector={inspector}
      />
    );
  }
  return (
    <PullRequestFilesScreenWithOwnDiff params={params} detail={detail} inspector={inspector} />
  );
}

function PullRequestFilesScreenWithOwnDiff(props: {
  readonly params: DetailRoutes["PullRequest"];
  readonly detail: PullRequestDetail | null;
  readonly inspector: PullRequestFilesInspector | undefined;
}) {
  const diff = usePullRequestDiff(props.params, props.detail?.headSha);
  return <PullRequestFilesScreenContent {...props} diff={diff} />;
}

function PullRequestFilesScreenContent(props: {
  readonly params: DetailRoutes["PullRequest"];
  readonly detail: PullRequestDetail | null;
  readonly diff: ReturnType<typeof usePullRequestDiff>;
  readonly inspector: PullRequestFilesInspector | undefined;
}) {
  const { params, detail, diff, inspector } = props;
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const pull = usePullRefresh(diff.refresh);
  const viewed = usePullRequestFilesViewed(params, detail);
  const [ownHideTests, setOwnHideTests] = useState(false);
  const hideTests = inspector?.hideTests ?? ownHideTests;
  const toggleHideTests = inspector?.onToggleHideTests ?? (() => setOwnHideTests((hide) => !hide));
  const selectedPath = inspector?.selectedPath ?? null;
  const onSelectPath = inspector?.onSelectPath;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const parsed = withoutTestFiles(diff.parsed, hideTests);
  const [rows] = useState(
    () =>
      new ListDataSource<Rows>({
        isContentEqualByType: {
          summary: (left, right) => left.data.text === right.data.text,
          directory: (left, right) =>
            left.data.directory === right.data.directory &&
            left.data.collapsed === right.data.collapsed,
          file: (left, right) =>
            left.data.file === right.data.file &&
            left.data.viewed === right.data.viewed &&
            left.data.selected === right.data.selected,
          more: (left, right) => left.data.busy === right.data.busy,
          message: (left, right) =>
            left.data.icon === right.data.icon &&
            left.data.title === right.data.title &&
            left.data.detail === right.data.detail,
        },
      }),
  );
  const actions: Actions = useMemo(
    () => ({
      openFile: (path) =>
        onSelectPath ? onSelectPath(path) : navigation.push("PullRequestDiff", { ...params, path }),
      toggleDirectory: (directory) =>
        setCollapsed((current) => {
          const next = new Set(current);
          if (!next.delete(directory)) next.add(directory);
          return next;
        }),
      loadMore: diff.loadMore,
    }),
    [diff.loadMore, navigation, params, onSelectPath],
  );

  // The native List owns its rows outside React.
  useEffect(() => {
    if (parsed.kind !== "files") {
      rows.replaceData([
        {
          type: "message",
          key: "message",
          data: diff.error
            ? {
                icon: "exclamationmark.triangle",
                title: m(msg("Couldn't load files")),
                detail: diff.error,
              }
            : diff.pending
              ? { icon: "ellipsis", title: m(msg("Loading changed files")), detail: "" }
              : { icon: "doc", title: m(msg("No text changes")), detail: "" },
        },
      ]);
      return;
    }
    const viewedCount = parsed.files.filter((file) => viewed.isViewed(file.path)).length;
    const summary = [
      m(
        msg`${plural({ count: parsed.fileCount }, { one: part`${{ count: parsed.fileCount }} file`, other: part`${{ count: parsed.fileCount }} files` })}`,
      ),
      `+${parsed.additions} −${parsed.deletions}`,
      viewed.supported
        ? m(
            msg`${plural({ count: viewedCount }, { one: part`${{ count: viewedCount }} viewed`, other: part`${{ count: viewedCount }} viewed` })}`,
          )
        : null,
      hideTests ? m(msg("test files hidden")) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const items: Array<ListItem<Rows>> = [
      { type: "summary", key: "summary", data: { text: viewed.error ?? summary } },
    ];
    parsed.files.forEach((file, index) => {
      const directory = fileDirectory(file.path);
      if (index === 0 || directory !== fileDirectory(parsed.files[index - 1]!.path)) {
        items.push({
          type: "directory",
          key: `directory:${directory}:${index}`,
          data: { directory, collapsed: collapsed.has(directory) },
        });
      }
      if (!collapsed.has(directory)) {
        items.push({
          type: "file",
          key: file.id,
          data: { file, viewed: viewed.isViewed(file.path), selected: file.path === selectedPath },
        });
      }
    });
    if (diff.nextCursor !== null) {
      items.push({ type: "more", key: "more", data: { busy: diff.pending } });
    }
    if (parsed.notice)
      items.push({ type: "summary", key: "notice", data: { text: parsed.notice } });
    rows.replaceData(items);
  }, [
    parsed,
    diff.error,
    diff.pending,
    diff.nextCursor,
    collapsed,
    hideTests,
    selectedPath,
    rows,
    viewed,
    m,
  ]);

  return (
    <ActionsContext.Provider value={actions}>
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          {...(inspector === undefined ? {} : { title: { text: m(msg("Files changed")) } })}
          filters={{
            items: [
              {
                id: "hide-tests",
                title: m(msg("Hide test files")),
                group: m(msg("Files")),
                on: hideTests,
              },
            ],
            onSelect: toggleHideTests,
          }}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={52}
          contentPadding={{
            left: insets.left,
            right: insets.right,
            bottom: 16,
          }}
          refreshControl={pull}
          layout={{ flex: 1 }}
        />
      </View>
    </ActionsContext.Provider>
  );
}
