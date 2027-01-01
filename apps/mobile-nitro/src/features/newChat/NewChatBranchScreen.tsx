import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, gitCommandErrorDetail } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { appendBranchPageCursor, summarizeBranchRefPages } from "@t3tools/client-runtime/state/vcs";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { VcsRef } from "@t3tools/contracts/git";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { useNewChatContext } from "./newChatContext.ts";

const PAGE_SIZE = 100;
const FIRST_PAGE: ReadonlyArray<number | undefined> = [undefined];
const NO_BRANCHES: ReadonlyArray<VcsRef> = [];
const NO_PAGES = Atom.make(summarizeBranchRefPages<unknown>([]));

/** apps/mobile's branchBadgeLabel, as a row subtitle. */
function branchBadge(
  branch: VcsRef,
  project: EnvironmentProject | null,
  m: MessageResolver,
): string | undefined {
  if (branch.current) {
    return m(msg({ context: "branch badge, the checked-out branch" })`current`);
  }
  if (branch.worktreePath && branch.worktreePath !== project?.workspaceRoot) {
    return m(msg({ context: "branch badge, checked out in another worktree" })`worktree`);
  }
  if (branch.isRemote) {
    return m(msg({ context: "branch badge, a remote-tracking branch" })`remote`);
  }
  if (branch.isDefault) {
    return m(msg({ context: "branch badge, the repository default branch" })`default`);
  }
  return undefined;
}

/** Each page of the project's refs matching `query`; a new query starts again from the first. */
function useBranchPages(project: EnvironmentProject | null, query: string, m: MessageResolver) {
  const targetKey =
    project === null || project.workspaceRoot === ""
      ? null
      : JSON.stringify([project.environmentId, project.workspaceRoot, query]);
  const [pagination, setPagination] = useState<{
    readonly targetKey: string | null;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({ targetKey, cursors: FIRST_PAGE });
  const cursors = pagination.targetKey === targetKey ? pagination.cursors : FIRST_PAGE;
  const pagesAtom = useMemo(
    () =>
      project === null || project.workspaceRoot === ""
        ? NO_PAGES
        : Atom.make((get) =>
            summarizeBranchRefPages(
              cursors.map((cursor) =>
                get(
                  vcsEnvironment.listRefs({
                    environmentId: project.environmentId,
                    input: {
                      cwd: project.workspaceRoot,
                      limit: PAGE_SIZE,
                      ...(query.length > 0 ? { query } : {}),
                      ...(cursor === undefined ? {} : { cursor }),
                    },
                  }),
                ),
              ),
            ),
          ),
    [cursors, project, query],
  );
  const pages = useAtomValue(pagesAtom);
  const nextCursor = pages.loadingMore ? null : (pages.data?.nextCursor ?? null);
  return {
    branches: pages.data?.refs ?? NO_BRANCHES,
    loading: pages.loadingInitial || pages.loadingMore,
    error: pages.failed !== undefined ? formatQueryError(pages.failed.cause, m) : null,
    loadMore:
      targetKey === null || nextCursor === null
        ? null
        : () =>
            setPagination((current) => {
              const currentCursors = current.targetKey === targetKey ? current.cursors : FIRST_PAGE;
              return {
                targetKey,
                cursors: appendBranchPageCursor(currentCursors, nextCursor),
              };
            }),
  };
}

/** Loads the next page as it scrolls into view, as apps/mobile's onEndReached does. */
function MoreRow(props: { readonly onLoad: () => void }) {
  const m = useMessages();
  // The native List mounts this cell as it nears the viewport; each page gives it a new key.
  useEffect(() => {
    props.onLoad();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer, not per render
  }, []);
  return <TextButton label={m(msg("Load more"))} onPress={props.onLoad} />;
}

function BranchRow(props: {
  readonly branch: VcsRef;
  readonly subtitle: string | undefined;
  readonly selected: boolean;
  readonly disabled: boolean;
  /** The rows share one card: the first and last round its corners. */
  readonly first: boolean;
  readonly last: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        paddingLeft: 15,
        paddingRight: 16,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Icon name="arrow.triangle.branch" size={17} color={theme.iconMuted} />
      <View layout={{ flex: 1 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={props.disabled ? theme.tertiary : theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          ellipsizeMode="tail"
          layout={{ height: 24 }}
        >
          {props.branch.name}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ height: 16 }}
          >
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
    </View>
  );
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: props.last ? 12 : 0 }}>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: props.first || props.last ? 24 : 0,
          maskedCorners: [
            ...(props.first ? (["topLeft", "topRight"] as const) : []),
            ...(props.last ? (["bottomLeft", "bottomRight"] as const) : []),
          ],
        }}
      >
        {props.first ? null : (
          <View layout={{ height: 1, marginLeft: 44 }} style={{ background: theme.separator }} />
        )}
        {props.disabled ? row : <Pressable onPress={props.onPress}>{row}</Pressable>}
      </View>
    </View>
  );
}

function BranchPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const context = useNewChatContext(props.draft);
  const { project, workspaceMode } = context;
  const worktree = workspaceMode === "worktree";
  const canSwitch = useEnvironmentScope(context.environmentId, AuthSourceControlWriteScope);
  const [switching, setSwitching] = useState<string | null>(null);
  const selected = worktree
    ? props.draft.pullRequestReference
      ? null
      : context.baseBranch
    : context.currentBranch;

  const select = async (branch: VcsRef) => {
    if (switching !== null || project === null) return;
    dismissKeyboard();
    if (worktree) {
      updateNewChat({ baseBranch: branch.name, pullRequestReference: undefined });
      navigation.goBack();
      return;
    }
    if (branch.current) {
      navigation.goBack();
      return;
    }
    setSwitching(branch.name);
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.switchRef,
      {
        environmentId: project.environmentId,
        input: { cwd: project.workspaceRoot, refName: branch.name },
      },
      { reportFailure: false },
    );
    setSwitching(null);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    const error = squashAtomCommandFailure(result);
    alert(
      mNow(msg("Could not switch branch")),
      gitCommandErrorDetail(error) ??
        (error instanceof Error ? errorDisplayMessage(error, mNow) : null) ??
        mNow(msg("The branch could not be checked out.")),
    );
  };

  return (
    <BranchPickerScreen
      title={worktree ? m(msg("Base branch")) : m(msg("Branch"))}
      project={project}
      selected={selected}
      checkout={!worktree}
      disabled={!worktree && !canSwitch}
      switching={switching}
      onSelect={(branch) => void select(branch)}
    >
      {worktree && context.isGitRepo ? (
        <View key="origin" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
          <GroupedSection>
            <Pressable
              onPress={() => updateNewChat({ startFromOrigin: !context.startFromOrigin })}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                height: 49,
                paddingLeft: 14,
                paddingRight: 14,
              }}
            >
              <Text
                fontSize={16}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flex: 1 }}
              >
                {m(msg("Start from remote"))}
              </Text>
              <Switch
                inRow
                value={context.startFromOrigin}
                accessibilityTitle={m(msg("Start from remote"))}
                onChange={(startFromOrigin) => updateNewChat({ startFromOrigin })}
              />
            </Pressable>
          </GroupedSection>
        </View>
      ) : null}
      {!worktree && !canSwitch ? (
        <Text
          key="readonly"
          fontSize={13}
          color={theme.secondary}
          numberOfLines={0}
          layout={{ paddingLeft: 20, paddingRight: 20, paddingBottom: 8 }}
        >
          {m(msg("This connection cannot switch branches."))}
        </Text>
      ) : null}
    </BranchPickerScreen>
  );
}

export function BranchPickerScreen(props: {
  readonly title: string;
  readonly project: EnvironmentProject | null;
  readonly selected: string | null;
  readonly checkout?: boolean;
  readonly disabled: boolean;
  readonly switching?: string | null;
  readonly onSelect: (branch: VcsRef) => void;
  readonly children: ReactNode;
}) {
  const { project, selected, switching } = props;
  const theme = useTheme();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const sanitizedQuery = sanitizeNewRefName(query);
  const pages = useBranchPages(project, sanitizedQuery, m);
  const branches = pages.branches;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: props.title }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage lazy paddingTop={16} paddingBottom={24}>
        {props.children}
        {branches.length === 0 ? (
          <ListMessage
            key="empty"
            icon="arrow.triangle.branch"
            title={
              pages.loading
                ? m(msg("Loading branches…"))
                : pages.error !== null
                  ? m(msg("Couldn't load branches"))
                  : sanitizedQuery.length > 0
                    ? m(msg("No matching branches"))
                    : m(msg("No branches available"))
            }
            {...(pages.error === null ? {} : { detail: pages.error })}
          />
        ) : null}
        {/* One List cell per branch, so a long ref list only mounts the rows on screen. */}
        {branches.map((branch, index) => {
          // The outbox starts a checkout in the project folder, so another worktree's branch waits.
          const elsewhere =
            props.checkout === true &&
            !branch.current &&
            branch.worktreePath !== null &&
            branch.worktreePath !== project?.workspaceRoot;
          return (
            <BranchRow
              key={`${branch.remoteName ?? "local"}:${branch.name}`}
              branch={branch}
              first={index === 0}
              last={index === branches.length - 1}
              subtitle={
                switching === branch.name
                  ? m(msg("Switching…"))
                  : elsewhere
                    ? m(msg("Checked out in another worktree"))
                    : branchBadge(branch, project, m)?.toUpperCase()
              }
              selected={branch.name === selected}
              disabled={switching != null || elsewhere || props.disabled}
              onPress={() => props.onSelect(branch)}
            />
          );
        })}
        {branches.length > 0 && pages.error !== null ? (
          <Text
            key="page-error"
            fontSize={13}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 4, paddingBottom: 8 }}
          >
            {pages.error}
          </Text>
        ) : null}
        {pages.loadMore === null ? null : (
          <MoreRow key={`more:${branches.length}`} onLoad={pages.loadMore} />
        )}
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskBranch picker: searchable, paged, a worktree's base or the checkout's branch. */
export function NewChatBranchScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <BranchPicker draft={draft} />;
}
