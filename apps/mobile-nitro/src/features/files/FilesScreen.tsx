import { msg } from "gt-i18n";
import type { EnvironmentId, ProjectEntry, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import { AsyncResult } from "effect/reactivity";
import { createContext, useContext, useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { useMessages } from "../../i18n/messages.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { useThreadWorkspace } from "./threadWorkspace.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

const SEARCH_LIMIT = 200;

type Rows = {
  entry: { readonly entry: ProjectEntry; readonly showPath: boolean; readonly selected: boolean };
  note: { readonly text: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

const OpenEntryContext = createContext<(entry: ProjectEntry) => void>(() => {});

function EntryRow(props: Rows["entry"]) {
  const theme = useTheme();
  const open = useContext(OpenEntryContext);
  const { entry } = props;
  const directory = entry.kind === "directory";
  const parent = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
  return (
    <View layout={{ paddingHorizontal: props.selected ? 8 : 0 }}>
      <Pressable
        onPress={() => open(entry)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 48,
          paddingLeft: props.selected ? 12 : 20,
          paddingRight: props.selected ? 8 : 16,
          paddingTop: 6,
          paddingBottom: 6,
        }}
        style={{
          background: props.selected ? theme.splitSelection : theme.screenClear,
          cornerRadius: props.selected ? 10 : 0,
          cornerCurve: "continuous",
        }}
      >
        <Icon
          name={directory ? "folder" : fileIconName(entry.path)}
          size={17}
          color={theme.iconSubtle}
        />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text
            fontSize={16}
            color={entry.ignored === true ? theme.secondary : theme.foreground}
            numberOfLines={1}
          >
            {fileBasename(entry.path)}
          </Text>
          {props.showPath && parent !== "" ? (
            <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
              {parent}
            </Text>
          ) : null}
        </View>
        {directory ? <Icon name="chevron.right" size={12} color={theme.tertiary} /> : null}
      </Pressable>
    </View>
  );
}

function Note(props: Rows["note"]) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 12 }}
    >
      {props.text}
    </Text>
  );
}

const renderers: ListRenderers<Rows> = {
  entry: ({ item }) => <EntryRow {...item.data} />,
  note: ({ item }) => <Note {...item.data} />,
  message: ({ item }) => <ListMessage {...item.data} />,
};

const byKindThenName = (left: ProjectEntry, right: ProjectEntry) =>
  left.kind === right.kind
    ? fileBasename(left.path).localeCompare(fileBasename(right.path))
    : left.kind === "directory"
      ? -1
      : 1;

/**
 * apps/mobile's thread Files browser: one folder of the thread's workspace at a time, folders
 * first, with a search across the whole workspace. Reading needs the session's file access.
 */
export function ThreadFilesScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadFiles"];
  return (
    <ThreadFilesBrowser
      environmentId={params.environmentId}
      threadId={params.threadId}
      directory={params.directory ?? ""}
      onOpenDirectory={(directory) =>
        navigation.push("ThreadFiles", {
          environmentId: params.environmentId,
          threadId: params.threadId,
          directory,
        })
      }
      onOpenFile={(path) =>
        navigation.push("ThreadFile", {
          environmentId: params.environmentId,
          threadId: params.threadId,
          path,
        })
      }
    />
  );
}

/**
 * Thread Files browser rendered inside the native 3rd Inspector column beside a thread or file.
 * Keeps folder browsing in local state so navigating directories stays inside the inspector.
 */
export function ThreadFilesInspectorPane(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly initialDirectory?: string;
  readonly selectedPath?: string | null;
  readonly onSelectFile: (path: string) => void;
}) {
  const [directory, setDirectory] = useState(props.initialDirectory ?? "");
  const goUp = () => {
    const slash = directory.lastIndexOf("/");
    setDirectory(slash < 0 ? "" : directory.slice(0, slash));
  };
  return (
    <ThreadFilesBrowser
      environmentId={props.environmentId}
      threadId={props.threadId}
      directory={directory}
      selectedPath={props.selectedPath ?? null}
      onGoUp={directory === "" ? undefined : goUp}
      onOpenDirectory={setDirectory}
      onOpenFile={props.onSelectFile}
    />
  );
}

function ThreadFilesBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly directory: string;
  readonly selectedPath?: string | null;
  readonly onGoUp?: (() => void) | undefined;
  readonly onOpenDirectory: (directory: string) => void;
  readonly onOpenFile: (path: string) => void;
}) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: props.environmentId,
    threadId: props.threadId,
  }));
  const { cwd, projectName } = useThreadWorkspace(threadRef);
  const m = useMessages();
  const access = useFilesystemReadAccess(props.environmentId);
  const { directory } = props;
  const [query, setQuery] = useState("");
  const search = query.trim().slice(0, 256);
  const readable = access.canReadFiles ? cwd : null;
  const listAtom =
    readable === null || search !== ""
      ? null
      : projectEnvironment.listEntries({
          environmentId: props.environmentId,
          input: { cwd: readable, directoryPath: directory },
        });
  const searchAtom =
    readable === null || search === ""
      ? null
      : projectEnvironment.searchEntries({
          environmentId: props.environmentId,
          input: { cwd: readable, query: search, limit: SEARCH_LIMIT },
        });
  const listResult = useOptionalAtomValue(listAtom);
  const searchResult = useOptionalAtomValue(searchAtom);
  const result = searchResult ?? listResult;
  const [rows] = useState(() => createListDataSource<Rows>());

  const open = (entry: ProjectEntry) => {
    if (entry.kind === "directory") {
      props.onOpenDirectory(entry.path);
    } else {
      props.onOpenFile(entry.path);
    }
  };

  // The native List owns its rows outside React.
  useEffect(() => {
    const message = (icon: string, title: string, detail = ""): ListItem<Rows> => ({
      type: "message",
      key: "message",
      data: { icon, title, detail },
    });
    if (!access.canReadFiles) {
      rows.replaceData([
        access.isPending
          ? message("ellipsis", m(msg("Checking file access...")))
          : message(
              "lock",
              m(msg("Files unavailable")),
              access.error ?? m(msg("This connection cannot read host files.")),
            ),
      ]);
      return;
    }
    if (cwd === null) {
      rows.replaceData([
        message(
          "folder",
          m(msg("Files unavailable")),
          m(msg("This thread does not have an active workspace path.")),
        ),
      ]);
      return;
    }
    if (result === null || result._tag === "Initial") {
      rows.replaceData([
        message("ellipsis", search === "" ? m(msg("Loading files…")) : m(msg("Searching files…"))),
      ]);
      return;
    }
    const value = AsyncResult.getOrElse(result, () => null);
    if (value === null) {
      rows.replaceData([
        message(
          "exclamationmark.triangle",
          m(msg("Couldn't load files")),
          result._tag === "Failure" ? formatQueryError(result.cause) : "",
        ),
      ]);
      return;
    }
    const entries = search === "" ? [...value.entries].sort(byKindThenName) : value.entries;
    const items: Array<ListItem<Rows>> = entries.map((entry) => ({
      type: "entry",
      key: entry.path,
      data: { entry, showPath: search !== "", selected: entry.path === props.selectedPath },
    }));
    if (items.length === 0) {
      items.push(
        search === ""
          ? message("folder", m(msg("This folder is empty")))
          : message("magnifyingglass", m(msg("No matching files"))),
      );
    }
    if (value.truncated) {
      items.push({
        type: "note",
        key: "truncated",
        data: {
          text:
            search === ""
              ? m(msg("This folder has more entries than can be listed."))
              : m(msg("Showing the first matches. Refine the search to narrow them.")),
        },
      });
    }
    rows.replaceData(items);
  }, [
    access.canReadFiles,
    access.isPending,
    access.error,
    cwd,
    result,
    search,
    rows,
    m,
    props.selectedPath,
  ]);

  const refresh = () => {
    const atom = searchAtom ?? listAtom;
    if (atom !== null) appAtomRegistry.refresh(atom);
  };

  return (
    <OpenEntryContext.Provider value={open}>
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={{
            text:
              directory === ""
                ? m(msg({ context: "screen title, workspace files" })`Files`)
                : fileBasename(directory),
            subtitle: directory === "" ? projectName : `${projectName} · ${directory}`,
          }}
          {...(props.onGoUp === undefined
            ? {}
            : {
                actions: {
                  items: [
                    { id: "up", title: m(msg("Parent folder")), systemImage: "chevron.left" },
                  ],
                  onSelect: () => props.onGoUp?.(),
                },
              })}
          search={{ placeholder: m(msg("Search files")), onChange: setQuery, debounceMs: 200 }}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={48}
          contentPadding={{ left: insets.left, right: insets.right, bottom: 16 }}
          refreshControl={{ refreshing: false, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </OpenEntryContext.Provider>
  );
}
