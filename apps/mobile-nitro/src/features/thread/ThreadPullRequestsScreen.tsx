import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canStartThreadPullRequestWatch,
  planThreadPullRequestMutation,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  openFirstPullRequestListLines,
  type PullRequestListLine,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { msg, select } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useReconciledThreadPullRequests } from "../../state/pullRequestObservations.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import {
  environmentThreadShells,
  projectAtomOrNone,
  threadEnvironment,
} from "../../state/threads.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, prompt, showAlert } from "../../ui/uikit.ts";
import { PullRequestAvatar } from "../pull-requests/PullRequestListRow.tsx";
import {
  changeRequestTermKind,
  pullRequestStatus,
  toneColor,
} from "../pull-requests/pullRequestPresentation.ts";

const isOpenLink = (link: ThreadPullRequestLink) =>
  link.snapshot === null || link.snapshot.state === "open";

async function report(title: string, pending: Promise<AtomCommandResult<unknown, unknown>>) {
  const result = await pending;
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  void showAlert(title, errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")));
}

function LinkedPullRequestRow(props: {
  readonly line: PullRequestListLine;
  readonly menu: ReadonlyArray<MenuEntry>;
  readonly onOpen: (link: ThreadPullRequestLink) => void;
  readonly onMenu: (link: ThreadPullRequestLink, id: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { link, depth, stack } = props.line;
  const snapshot = link.snapshot;
  const status = snapshot === null ? null : pullRequestStatus(snapshot);
  const row = (
    <Pressable
      onPress={() => props.onOpen(link)}
      layout={{ flexDirection: "row", gap: 12, paddingLeft: 16 + Math.min(depth, 3) * 16 }}
    >
      <View layout={{ paddingTop: 12 }}>
        <Icon
          name={status?.icon ?? "arrow.triangle.pull"}
          size={18}
          color={status === null ? theme.iconMuted : toneColor(theme, status.tone)}
        />
      </View>
      <View layout={{ flex: 1, gap: 4, paddingTop: 10, paddingBottom: 10 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {snapshot?.author ? <PullRequestAvatar actor={snapshot.author} size={16} /> : null}
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {link.repository}
          </Text>
          <Text fontSize={12} color={theme.tertiary}>
            {`#${link.number}`}
          </Text>
          <View layout={{ flex: 1 }} />
          {stack ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="square.3.layers.3d" size={12} color={theme.muted} />
              <Text fontSize={11} color={theme.muted}>
                {String(stack.size)}
              </Text>
            </View>
          ) : null}
          {isOpenLink(link) && link.watch !== undefined ? (
            <Icon name="eye" size={13} color={theme.muted} />
          ) : null}
        </View>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {snapshot?.title ?? m(msg("Waiting for host state"))}
        </Text>
        {link.watch?.inbox ? (
          <Text fontSize={12} color={theme.muted}>
            {link.watch.inbox.once ? m(msg("Until next update")) : m(msg("Tracking"))}
          </Text>
        ) : null}
        {link.inboxNotice ? (
          <Text fontSize={12} color={theme.foreground}>
            {link.inboxNotice.summary}
          </Text>
        ) : null}
        {link.watch?.inbox?.status ? (
          <Text fontSize={12} color={theme.muted}>
            {link.watch.inbox.status}
          </Text>
        ) : null}
        {link.watch?.inbox?.followUpAt && !link.watch.inbox.notifiedAt ? (
          <Text fontSize={12} color={theme.muted}>
            {m(msg("Follow up"))} {new Date(link.watch.inbox.followUpAt).toLocaleString()}
          </Text>
        ) : null}
        <View layout={{ height: 1, marginTop: 6 }} style={{ background: theme.borderSubtle }} />
      </View>
    </Pressable>
  );
  return (
    <ContextMenu
      title={`#${link.number} · ${link.repository}`}
      items={props.menu}
      onSelect={(id) => props.onMenu(link, id)}
    >
      {row}
    </ContextMenu>
  );
}

/** apps/mobile's ThreadPullRequestsSheet: the thread's linked pull requests, open ones first. */
export function ThreadPullRequestsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadPullRequests"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, thread?.projectId));
  const capabilities = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(threadRef.environmentId)?.environment.capabilities,
  );
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const canEdit = canOperate && capabilities !== undefined;
  const canWatch = canOperate && capabilities?.threadPullRequestWatch === true;
  const canStartWatch = canWatch && thread !== null && canStartThreadPullRequestWatch(thread);
  const terminology = sourceControlClients.get(project?.repositoryIdentity?.provider).changeRequest;
  const term = changeRequestTermKind(terminology.singular);

  const pullRequests = useReconciledThreadPullRequests(
    threadRef.environmentId,
    thread?.pullRequests,
  );
  const lines = openFirstPullRequestListLines(capabilities === undefined ? [] : pullRequests);
  const openCount = lines.filter((line) => isOpenLink(line.link)).length;

  const setLinked = (
    reference: { host: string; repository: string; number: number; url: string },
    linked: boolean,
  ) => {
    if (thread === null) return;
    const mutation = planThreadPullRequestMutation({
      capabilities,
      threadId: thread.id,
      reference,
      linked,
    });
    if (mutation === null) return;
    const { environmentId } = thread;
    void report(
      linked
        ? mNow(
            msg`${select({ term }, { mr: "Couldn't link this merge request", cr: "Couldn't link this change request", other: "Couldn't link this pull request" })}`,
          )
        : mNow(
            msg`${select({ term }, { mr: "Couldn't unlink this merge request", cr: "Couldn't unlink this change request", other: "Couldn't unlink this pull request" })}`,
          ),
      mutation.type === "thread.pull-request.link"
        ? runAtomCommand(
            appAtomRegistry,
            threadEnvironment.linkPullRequest,
            { environmentId, input: mutation.input },
            { reportFailure: false },
          )
        : runAtomCommand(
            appAtomRegistry,
            threadEnvironment.unlinkPullRequest,
            { environmentId, input: mutation.input },
            { reportFailure: false },
          ),
    );
  };

  const promptLink = async () => {
    const reference = await prompt({
      title: m(
        msg`${select({ term }, { mr: "Link merge request (URL or #123)", cr: "Link change request (URL or #123)", other: "Link pull request (URL or #123)" })}`,
      ),
      initialValue: "",
      confirmText: m(msg({ context: "verb, confirms linking a pull request" })`Link`),
    });
    if (reference === undefined || reference.trim() === "") return;
    const resolved = resolveLinkPullRequestInput(
      {
        reference,
        project: pullRequestLinkProject(project?.repositoryIdentity),
        hasProject: () => true,
      },
      mNow,
    );
    const failure = mNow(
      msg`${select({ term }, { mr: "Couldn't link this merge request", cr: "Couldn't link this change request", other: "Couldn't link this pull request" })}`,
    );
    if (resolved === null) {
      void showAlert(
        failure,
        mNow(
          msg`${select({ term }, { mr: "Use a merge request URL, 123, or #123.", cr: "Use a change request URL, 123, or #123.", other: "Use a pull request URL, 123, or #123." })}`,
        ),
      );
      return;
    }
    if ("error" in resolved) {
      void showAlert(failure, resolved.error);
      return;
    }
    setLinked(resolved.link, true);
  };

  const menu = (link: ThreadPullRequestLink): MenuEntry[] => {
    const watching = link.watch !== undefined;
    return [
      { id: "copy", title: m(msg("Copy link")), systemImage: "link" },
      { id: "browser", title: m(msg("Open in browser")), systemImage: "safari" },
      ...(link.inboxNotice?.url
        ? [{ id: "update", title: m(msg("Open update")), systemImage: "safari" }]
        : []),
      ...(!watching &&
      canStartWatch &&
      capabilities?.threadPullRequestSnooze === true &&
      isOpenLink(link)
        ? [{ id: "snooze", title: m(msg("Snooze until next update")), systemImage: "clock" }]
        : []),
      ...(!link.watch?.inbox &&
      canStartWatch &&
      capabilities?.threadPullRequestInbox === true &&
      isOpenLink(link)
        ? [
            {
              id: "track",
              title:
                link.endedWatch?.inbox && !link.endedWatch.inbox.once
                  ? m(msg("Resume tracking"))
                  : link.snapshot?.isDraft
                    ? m(msg("Track when ready"))
                    : m(msg("Track & snooze")),
              systemImage: "bell",
            },
          ]
        : []),
      ...((watching ? canWatch : canStartWatch) && isOpenLink(link)
        ? [
            {
              id: "watch",
              title: link.watch?.inbox
                ? link.watch.inbox.once
                  ? m(msg("Wake thread"))
                  : m(msg("Stop tracking"))
                : watching
                  ? m(msg("Stop watching"))
                  : capabilities?.threadPullRequestInbox
                    ? m(msg("Watch with agent"))
                    : m(msg("Watch for changes")),
              systemImage: watching ? "eye.slash" : "eye",
            },
          ]
        : []),
      ...(canEdit
        ? [
            {
              id: "unlink",
              title:
                link.source === "stack"
                  ? m(msg("Dismiss from thread"))
                  : m(msg("Unlink from thread")),
              systemImage: "xmark",
              destructive: true,
            },
          ]
        : []),
    ];
  };

  const onMenu = (link: ThreadPullRequestLink, id: string) => {
    if (id === "copy") copyText(link.url);
    else if (id === "browser") openUrl(link.url);
    else if (id === "update" && link.inboxNotice?.url) openUrl(link.inboxNotice.url);
    else if (id === "unlink") setLinked(link, false);
    else if ((id === "watch" || id === "track" || id === "snooze") && thread !== null)
      void report(
        mNow(msg("Couldn't change watching")),
        runAtomCommand(
          appAtomRegistry,
          threadEnvironment.watchPullRequest,
          {
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              host: link.host,
              repository: link.repository,
              number: link.number,
              watching: id === "track" || link.watch === undefined,
              ...(id === "track"
                ? { delivery: "inbox" as const }
                : id === "snooze"
                  ? { delivery: "snooze" as const }
                  : {}),
            },
          },
          { reportFailure: false },
        ),
      );
  };

  const open = (link: ThreadPullRequestLink) => {
    if (thread === null) return;
    navigation.push("PullRequest", {
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      fromLinkedList: true,
      host: link.host,
      repository: link.repository,
      number: link.number,
      title: link.snapshot?.title ?? `#${link.number}`,
    });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(
            msg`${select({ term }, { mr: "Linked merge requests", cr: "Linked change requests", other: "Linked pull requests" })}`,
          ),
        }}
        {...(canEdit
          ? {
              actions: {
                items: [
                  {
                    id: "link",
                    title: m(
                      msg`${select({ term }, { mr: "Link merge request", cr: "Link change request", other: "Link pull request" })}`,
                    ),
                    systemImage: "plus",
                  },
                ],
                onSelect: () => void promptLink(),
              },
            }
          : {})}
      />
      <ScrollPage paddingHorizontal={8} paddingBottom={24}>
        {lines.length === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(
              msg`${select({ term }, { mr: "No linked merge requests.", cr: "No linked change requests.", other: "No linked pull requests." })}`,
            )}
          </Text>
        ) : (
          <>
            <Text
              key="summary"
              fontSize={12}
              color={theme.muted}
              layout={{ paddingLeft: 16, paddingTop: 8, paddingBottom: 4 }}
            >
              {m(msg`${{ open: openCount }} open · ${{ linked: lines.length }} linked`)}
            </Text>
            {lines.map((line) => (
              <LinkedPullRequestRow
                key={threadPullRequestKeyOf(line.link)}
                line={line}
                menu={menu(line.link)}
                onOpen={open}
                onMenu={onMenu}
              />
            ))}
          </>
        )}
      </ScrollPage>
    </View>
  );
}
