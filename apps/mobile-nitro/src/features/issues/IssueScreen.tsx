import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  beginIssueCommentPost,
  clearIssueCommentDraftsEnvironment,
  createIssueCommentPager,
  editIssueCommentDraft,
  finishIssueCommentPost,
  issueCommentDraftAtom,
} from "@t3tools/client-runtime/state/issues";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { workflowRunsAboutIssue } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueActor,
  IssueComment,
  IssueDetail,
  IssueEvent,
  IssueEventReference,
  IssueReaction,
  IssueState,
  IssueSummary,
} from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, plural, part } from "gt-i18n";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  forgeEnvironmentsAtom,
  formatQueryError,
  issues,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl } from "../../ui/uikit.ts";
import { ForgeChangeRequest, ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { CommentComposer, LabelPills, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { ReactionPills } from "../forge/ReactionPills.tsx";
import { closedAgo, openedAgo } from "@t3tools/client-runtime/relative-time";
import { pullRequestStatus, toneColor } from "../pull-requests/pullRequestPresentation.ts";
import {
  type IssueParams,
  issueIdentity,
  issueTarget,
  refreshIssueLists,
  useIssueAccess,
  useIssueConnected,
} from "./issueAccess.ts";
import { issueStatus, issueTimeline } from "./issuePresentation.ts";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type IssueAccess = NonNullable<ReturnType<typeof useIssueAccess>>;

type Rows = {
  identity: {
    readonly issue: IssueSummary;
    readonly access: IssueAccess | null;
    readonly busy: boolean;
  };
  error: { readonly message: string };
  loading: { readonly identified: boolean };
  description: { readonly detail: IssueDetail; readonly canReact: boolean };
  linkedPullRequests: { readonly detail: IssueDetail };
  linkedThreads: { readonly detail: IssueDetail };
  workflowRuns: { readonly detail: IssueDetail };
  heading: { readonly title: string };
  older: { readonly loading: boolean; readonly disabled: boolean };
  empty: Record<string, never>;
  comment: { readonly comment: IssueComment; readonly canReact: boolean };
  event: { readonly event: IssueEvent; readonly sentence: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

clearWhenEnvironmentRemoved((environmentId) =>
  clearIssueCommentDraftsEnvironment(appAtomRegistry, environmentId),
);

// What was typed since a post began, by the draft it posts, which takes no edits until it settles.
// Kept here because the page can close and open again before then.
const typedWhilePosting = new WeakMap<object, string>();

/** Reads the unsent comment here, so typing does not redraw the issue's rows. */
function IssueCommentComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly issueUrl: string;
  readonly placeholder: string;
  readonly bottomInset: number;
  readonly onSend: (body: string) => Promise<string | null>;
}) {
  const draftAtom = issueCommentDraftAtom(props.environmentId, props.issueUrl);
  const draft = useAtomValue(draftAtom);
  return (
    <CommentComposer
      placeholder={props.placeholder}
      bottomInset={props.bottomInset}
      savedDraft={typedWhilePosting.get(draft) ?? draft.body}
      posting={draft.posting}
      onDraftChange={(body) => {
        const current = appAtomRegistry.get(draftAtom);
        if (current.posting) typedWhilePosting.set(current, body);
        else editIssueCommentDraft(appAtomRegistry, draftAtom, { body });
      }}
      onSend={async (body) => {
        const pending = beginIssueCommentPost(appAtomRegistry, draftAtom, body);
        if (pending === null) return null;
        const failure = await props.onSend(body);
        // The environment was removed, and its drafts with it.
        if (appAtomRegistry.get(draftAtom) !== pending) return failure;
        const typed = typedWhilePosting.get(pending) ?? body;
        Atom.batch(() => {
          finishIssueCommentPost(appAtomRegistry, draftAtom, pending, failure === null);
          if (typed !== body) editIssueCommentDraft(appAtomRegistry, draftAtom, { body: typed });
        });
        return failure;
      }}
    />
  );
}

const IssueContext = createContext<{
  readonly params: IssueParams;
  readonly moveTo: (state: string) => void;
  readonly loadOlder: () => void;
} | null>(null);

function useIssueContext() {
  const context = useContext(IssueContext);
  if (context === null) throw new Error("IssueScreen provides the issue context.");
  return context;
}

function Avatar(props: { readonly actor: IssueActor | null; readonly size: number }) {
  const theme = useTheme();
  return props.actor?.avatarUrl ? (
    <RemoteImage url={props.actor.avatarUrl} size={props.size} />
  ) : (
    <Icon name="person.crop.circle.fill" size={props.size} color={theme.iconMuted} />
  );
}

function SectionHeading(props: { readonly title: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
      {props.title}
    </Text>
  );
}

/** A small tinted pill that opens an editor, like apps/mobile's Chip size="small". */
function SmallChip(props: {
  readonly label: string;
  readonly icon: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        height: 26,
        paddingLeft: 10,
        paddingRight: 10,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 13 }}
    >
      <Icon name={props.icon} size={12} color={theme.secondary} />
      <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function StateControl(props: {
  readonly state: IssueState;
  readonly states: ReadonlyArray<IssueState>;
  readonly busy: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { moveTo } = useIssueContext();
  const status = issueStatus(props.state);
  const color = toneColor(theme, status.tone);
  const moves = props.busy ? [] : props.states;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 6,
        minHeight: 32,
      }}
    >
      <Icon name={status.icon} size={14} color={color} />
      <Text fontSize={12} fontWeight="medium" color={color}>
        {status.label}
      </Text>
      {moves.length > 0 ? <Icon name="chevron.down" size={9} color={theme.iconMuted} /> : null}
      {moves.length > 0 ? (
        <MenuOverlay
          accessibilityTitle={m(msg`Issue state, ${{ state: status.label }}`)}
          // The name is the id: unique within a workflow.
          items={moves.map((move) => ({
            id: move.name,
            title: move.name,
            group: m(msg("Issue state")),
            on: false,
          }))}
          onSelect={moveTo}
        />
      ) : null}
    </View>
  );
}

function Identity(props: Rows["identity"]) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params } = useIssueContext();
  const { issue, access } = props;
  return (
    <View layout={{ gap: 12, paddingBottom: 20 }}>
      <StateControl state={issue.state} states={access?.states ?? []} busy={props.busy} />
      <Text
        fontSize={20}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={0}
        lineHeight={28}
      >
        {issue.title}
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Avatar actor={issue.author} size={20} />
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {issue.author?.login ?? m(msg("Unknown author"))}
        </Text>
        <RelativeTimeText
          timestamp={issue.closedAt ?? issue.createdAt}
          sentence={issue.closedAt ? closedAgo : openedAgo}
          fontSize={11}
          color={theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
        />
      </View>
      {issue.labels.length > 0 || access?.labels === true ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <LabelPills labels={issue.labels} />
          {access?.labels === true ? (
            <SmallChip
              label={
                issue.labels.length
                  ? m(msg({ context: "verb, edits labels" })`Edit`)
                  : m(msg("Add labels"))
              }
              icon="tag"
              onPress={() => navigation.push("IssueLabels", params)}
            />
          ) : null}
        </View>
      ) : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text fontSize={12} color={theme.secondary}>
          {m(msg("Assignees"))}
        </Text>
        {issue.assignees.length === 0 ? (
          <Text fontSize={12} color={theme.secondary}>
            {m(msg({ context: "no assignees" })`none`)}
          </Text>
        ) : null}
        {issue.assignees.map((actor) => (
          <View key={actor.login} layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Avatar actor={actor} size={18} />
            <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
              {actor.login}
            </Text>
          </View>
        ))}
        {access?.assignees === true ? (
          <SmallChip
            label={
              issue.assignees.length
                ? m(msg({ context: "verb, edits assignees" })`Edit`)
                : m(msg({ context: "verb, assigns people to an issue" })`Assign`)
            }
            icon="person.badge.plus"
            onPress={() => navigation.push("IssueAssignees", params)}
          />
        ) : null}
      </View>
    </View>
  );
}

function ErrorRow(props: Rows["error"]) {
  const theme = useTheme();
  return (
    <Text fontSize={14} color={theme.danger} numberOfLines={0} layout={{ paddingBottom: 20 }}>
      {props.message}
    </Text>
  );
}

function Bar(props: {
  readonly height: number;
  readonly width?: number;
  readonly radius?: number;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        height: props.height,
        ...(props.width === undefined ? {} : { width: props.width }),
      }}
      style={{ background: theme.subtle, cornerRadius: props.radius ?? 4 }}
    />
  );
}

/** apps/mobile's IssueLoadingBody: the description and activity, drawn as placeholders. */
function LoadingRow() {
  const m = useMessages();
  return (
    <View layout={{ gap: 20 }}>
      <View layout={{ gap: 12 }}>
        <SectionHeading title={m(msg("Description"))} />
        <View layout={{ gap: 12, paddingTop: 4, paddingBottom: 4 }}>
          <Bar height={16} />
          <Bar height={16} />
          <Bar height={16} width={220} />
        </View>
      </View>
      <View layout={{ gap: 12 }}>
        <SectionHeading title={m(msg("Activity"))} />
        <Bar height={80} radius={16} />
        <Bar height={80} radius={16} />
      </View>
    </View>
  );
}

/** An issue opened from a link has no list row to show, so its identity is a placeholder too. */
function IssueSkeleton() {
  return (
    <View layout={{ gap: 12 }}>
      <Bar height={14} width={72} />
      <Bar height={22} />
      <Bar height={22} width={200} />
      <Bar height={14} width={160} />
      <View layout={{ height: 8 }} />
      <LoadingRow />
    </View>
  );
}

function Reactions(props: {
  readonly reactions: ReadonlyArray<IssueReaction>;
  readonly canReact: boolean;
  readonly subjectId?: string;
}) {
  const { params } = useIssueContext();
  const target = issueTarget(params);
  return (
    <ReactionPills
      reactions={props.reactions}
      canReact={props.canReact}
      onReact={async (content, reacted) =>
        (
          await runAtomCommand(
            appAtomRegistry,
            issues.react,
            {
              ...target,
              input: {
                ...target.input,
                ...(props.subjectId === undefined ? {} : { subjectId: props.subjectId }),
                content,
                reacted,
              },
            },
            { reportFailure: false },
          )
        )._tag === "Success"
      }
    />
  );
}

function Description(props: Rows["description"]) {
  const m = useMessages();
  const theme = useTheme();
  const { detail } = props;
  return (
    <View layout={{ gap: 12, paddingBottom: 20 }}>
      <SectionHeading title={m(msg("Description"))} />
      {detail.body.trim() === "" ? (
        <Text fontSize={15} color={theme.secondary}>
          {m(msg("No description provided."))}
        </Text>
      ) : (
        <ForgeMarkdown text={detail.body} />
      )}
      {detail.reactions !== undefined ? (
        <Reactions reactions={detail.reactions} canReact={props.canReact} />
      ) : null}
    </View>
  );
}

function LinkCard(props: {
  readonly icon: string;
  readonly iconColor: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      <Icon name={props.icon} size={15} color={props.iconColor} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={14} color={theme.foreground} numberOfLines={2}>
          {props.title}
        </Text>
        {props.subtitle === null ? null : (
          <Text fontSize={11} color={theme.secondary} numberOfLines={1} iosRenderer="label">
            {props.subtitle}
          </Text>
        )}
      </View>
      <Icon name="chevron.right" size={12} color={theme.iconMuted} />
    </Pressable>
  );
}

function LinkedPullRequests(props: Rows["linkedPullRequests"]) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params } = useIssueContext();
  // Only a git host's tracker shares its host with the change request it links.
  const sameHost = sourceControlClients.find(params.tracker) !== undefined;
  return (
    <View layout={{ gap: 8, paddingBottom: 20 }}>
      <SectionHeading title={m(msg("Linked pull requests"))} />
      {props.detail.linkedPullRequests.map((link) => {
        const status = pullRequestStatus(link);
        return (
          <LinkCard
            key={`${link.repository}#${link.number}`}
            icon={status.icon}
            iconColor={toneColor(theme, status.tone)}
            title={link.title}
            subtitle={`${link.repository}#${link.number}${link.closesIssue ? ` · ${m(msg({ context: "the pull request closes this issue" })`closes`)}` : ""}`}
            onPress={() =>
              sameHost
                ? navigation.push("PullRequest", {
                    environmentId: params.environmentId,
                    projectId: params.projectId,
                    ...(params.host ? { host: params.host } : {}),
                    repository: link.repository,
                    number: link.number,
                    title: `#${link.number}`,
                  })
                : openUrl(link.url)
            }
          />
        );
      })}
    </View>
  );
}

/** The threads this issue is linked to, most recently active first; hidden while there are none. */
function LinkedThreads(props: Rows["linkedThreads"]) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params } = useIssueContext();
  const { environmentId, input } = issueTarget(params);
  const relations = useAtomValue(
    issues.linkedThreads({
      environmentId,
      input: {
        tracker: input.tracker,
        host: props.detail.host,
        scope: input.scope,
        key: input.key,
      },
    }),
  );
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const loadedThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsAtom(environmentId),
  );
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = visibleLinkedThreads(
    AsyncResult.getOrElse(relations, () => null)?.threads ?? [],
    environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  if (threads.length === 0) return null;
  return (
    <View layout={{ gap: 8, paddingBottom: 20 }}>
      <SectionHeading title={m(msg("Linked threads"))} />
      {threads.map((thread) => {
        const title = thread.title || m(msg("Untitled thread"));
        return (
          <LinkCard
            key={thread.id}
            icon="bubble.left"
            iconColor={theme.iconMuted}
            title={title}
            subtitle={thread.archivedAt !== null ? m(msg("Archived thread")) : null}
            onPress={() =>
              navigation.push("Thread", {
                environmentId,
                threadId: thread.id,
                title,
                subtitle:
                  projects.find(
                    (project) =>
                      project.environmentId === environmentId && project.id === thread.projectId,
                  )?.title ?? m(msg("Project")),
              })
            }
          />
        );
      })}
    </View>
  );
}

/** Rendered only for issues whose host lists linked threads. */
function LinkedThreadsRow(props: Rows["linkedThreads"]) {
  const { params } = useIssueContext();
  const listsThreads =
    useAtomValue(forgeEnvironmentsAtom).find(
      (environment) => environment.environmentId === params.environmentId,
    )?.issueLinkedThreads === true;
  return listsThreads ? <LinkedThreads detail={props.detail} /> : null;
}

/** apps/mobile's WorkflowRunsAbout under the linked threads: the runs about this issue. */
function WorkflowRunsRow(props: Rows["workflowRuns"]) {
  const { params } = useIssueContext();
  const { input } = issueTarget(params);
  return (
    <WorkflowRunsAbout
      item={workflowRunsAboutIssue({ ...input, host: params.host }, props.detail)}
      headingSize={16}
      paddingBottom={20}
    />
  );
}

function Heading(props: Rows["heading"]) {
  return (
    <View layout={{ paddingBottom: 12 }}>
      <SectionHeading title={props.title} />
    </View>
  );
}

function OlderRow(props: Rows["older"]) {
  const m = useMessages();
  const { loadOlder } = useIssueContext();
  return (
    <TextButton
      label={m(msg("Load older comments"))}
      busy={props.loading}
      onPress={() => {
        if (!props.disabled) loadOlder();
      }}
    />
  );
}

function EmptyRow() {
  const m = useMessages();
  const theme = useTheme();
  return (
    <Text fontSize={14} color={theme.secondary}>
      {m(msg("Nothing has happened here yet."))}
    </Text>
  );
}

function CommentRow(props: Rows["comment"]) {
  const m = useMessages();
  const theme = useTheme();
  const { comment } = props;
  return (
    <View layout={{ paddingBottom: 12 }}>
      <View
        layout={{ padding: 12, gap: 12 }}
        style={{ background: theme.groupedCard, cornerRadius: 16 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Avatar actor={comment.author} size={22} />
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {comment.author?.login ?? m(msg("Unknown author"))}
          </Text>
          <RelativeTimeText timestamp={comment.createdAt} fontSize={11} color={theme.tertiary} />
        </View>
        {comment.body.trim() === "" ? null : <ForgeMarkdown text={comment.body} />}
        {comment.reactions !== undefined ? (
          <Reactions
            reactions={comment.reactions}
            canReact={props.canReact}
            subjectId={comment.id}
          />
        ) : null}
      </View>
    </View>
  );
}

function EventRow(props: Rows["event"]) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params } = useIssueContext();
  const { event } = props;
  const source = event.reference;
  // Only a git host's tracker shares its host with the change request it links.
  const sameHost = sourceControlClients.find(params.tracker) !== undefined;
  const openSource = (target: IssueEventReference) => {
    const host = params.host ? { host: params.host } : {};
    if (target.kind === "issue")
      navigation.push("Issue", {
        environmentId: params.environmentId,
        projectId: params.projectId,
        tracker: params.tracker,
        ...host,
        scope: target.repository,
        issueKey: String(target.number),
        title: `#${target.number}`,
        url: target.url,
      });
    else if (sameHost)
      navigation.push("PullRequest", {
        environmentId: params.environmentId,
        projectId: params.projectId,
        ...host,
        repository: target.repository,
        number: target.number,
        title: `#${target.number}`,
      });
    else openUrl(target.url);
  };
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
        paddingBottom: 12,
      }}
    >
      <Avatar actor={event.actor} size={18} />
      <Text fontSize={12} color={theme.muted} numberOfLines={0} layout={{ flex: 1 }}>
        {`${event.actor?.login ?? m(msg({ context: "an unknown person" })`Someone`)} ${props.sentence}`}
      </Text>
      {source === undefined ? null : (
        <Icon name="arrow.up.right" size={10} color={theme.primaryText} />
      )}
      <RelativeTimeText timestamp={event.createdAt} fontSize={11} color={theme.tertiary} />
    </View>
  );
  return source === undefined ? (
    row
  ) : (
    <Pressable onPress={() => openSource(source)}>{row}</Pressable>
  );
}

const renderers: ListRenderers<Rows> = {
  identity: ({ item }) => (
    <Identity issue={item.data.issue} access={item.data.access} busy={item.data.busy} />
  ),
  error: ({ item }) => <ErrorRow message={item.data.message} />,
  loading: ({ item }) => (item.data.identified ? <LoadingRow /> : <IssueSkeleton />),
  description: ({ item }) => (
    <Description detail={item.data.detail} canReact={item.data.canReact} />
  ),
  linkedPullRequests: ({ item }) => <LinkedPullRequests detail={item.data.detail} />,
  linkedThreads: ({ item }) => <LinkedThreadsRow detail={item.data.detail} />,
  workflowRuns: ({ item }) => <WorkflowRunsRow detail={item.data.detail} />,
  heading: ({ item }) => <Heading title={item.data.title} />,
  older: ({ item }) => <OlderRow loading={item.data.loading} disabled={item.data.disabled} />,
  empty: () => <EmptyRow />,
  comment: ({ item }) => <CommentRow comment={item.data.comment} canReact={item.data.canReact} />,
  event: ({ item }) => <EventRow event={item.data.event} sentence={item.data.sentence} />,
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
};

const NO_DATA: Record<string, never> = {};

// Another issue pushed from this one is its own screen, so the draft and older comments are keyed
// by the route.
function IssueDetailsInspectorPane(props: {
  readonly detail: IssueDetail;
  readonly access: IssueAccess | null;
  readonly busy: boolean;
  readonly params: IssueParams;
  readonly moveTo: (state: string) => void;
  readonly loadOlder: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { detail } = props;
  return (
    <IssueContext.Provider
      value={{ params: props.params, moveTo: props.moveTo, loadOlder: props.loadOlder }}
    >
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={{
            text: m(msg("Issue details")),
            subtitle: detail.displayKey,
          }}
        />
        <ScrollPage gap={16} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
          <Identity issue={detail} access={props.access} busy={props.busy} />
          {detail.linkedPullRequests.length > 0 ? <LinkedPullRequests detail={detail} /> : null}
          <LinkedThreads detail={detail} />
        </ScrollPage>
      </View>
    </IssueContext.Provider>
  );
}

export function IssueScreen() {
  const route = useRoute().params as DetailRoutes["Issue"];
  const params = useMemo(() => issueIdentity(route), [route]);
  return <IssueRoute params={params} initialSummary={route.initialSummary ?? null} />;
}

function IssueRoute(props: {
  readonly params: IssueParams;
  readonly initialSummary: IssueSummary | null;
}) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params, initialSummary } = props;
  const target = useMemo(() => issueTarget(params), [params]);
  const connected = useIssueConnected(params.environmentId);
  const detailAtom = issues.detail(target);
  const detailResult = useAtomValue(detailAtom);
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError = detailResult._tag === "Failure" ? formatQueryError(detailResult.cause) : null;
  const access = useIssueAccess(params, detail);
  const [pager] = useState(() => createIssueCommentPager(detailAtom));
  const { comments, nextCursor, loadingOlder, canLoadOlder } = useAtomValue(pager.view);
  const [busy, setBusy] = useState<"comment" | "state" | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [olderCommentsError, setOlderCommentsError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const moveTo = (state: string) => {
    if (busy !== null) return;
    setBusy("state");
    setMutationError(null);
    void runAtomCommand(
      appAtomRegistry,
      issues.setState,
      { ...target, input: { ...target.input, state } },
      { reportFailure: false },
    ).then((result) => {
      const failure = commandError(result);
      setBusy(null);
      setMutationError(failure);
      if (failure === null) refreshIssueLists(target.environmentId);
    });
  };
  const loadOlder = () => {
    if (busy !== null) return;
    void pager
      .loadOlder(appAtomRegistry, (cursor) => {
        setOlderCommentsError(null);
        return runAtomCommand(
          appAtomRegistry,
          issues.comments,
          { ...target, input: { ...target.input, cursor } },
          { reportFailure: false },
        );
      })
      .then((failure) => {
        if (failure) setOlderCommentsError(mNow(msg("Older comments could not be read.")));
      });
  };

  const [rows] = useState(() => new ListDataSource<Rows>());
  const canReact = access?.react === true;
  const shownError = mutationError ?? olderCommentsError ?? (detail ? detailError : null);

  // The native List owns its rows outside React.
  useEffect(() => {
    if (detail === null) {
      rows.replaceData([
        ...(initialSummary === null
          ? []
          : [
              {
                type: "identity" as const,
                key: "identity",
                data: { issue: initialSummary, access: null, busy: false },
              },
            ]),
        detailError && !detailResult.waiting
          ? {
              type: "message",
              key: "message",
              data: {
                icon: "exclamationmark.triangle",
                title: m(msg("Couldn't load this issue")),
                detail: detailError,
              },
            }
          : { type: "loading", key: "loading", data: { identified: initialSummary !== null } },
      ]);
      return;
    }
    const timeline = issueTimeline({ comments, events: detail.events }, m);
    rows.replaceData([
      {
        type: "identity",
        key: "identity",
        data: { issue: detail, access, busy: busy === "state" },
      },
      ...(shownError === null
        ? []
        : [{ type: "error" as const, key: "error", data: { message: shownError } }]),
      { type: "description", key: "description", data: { detail, canReact } },
      ...(detail.linkedPullRequests.length > 0
        ? [{ type: "linkedPullRequests" as const, key: "linked-prs", data: { detail } }]
        : []),
      { type: "linkedThreads", key: "linked-threads", data: { detail } },
      { type: "workflowRuns", key: "workflow-runs", data: { detail } },
      {
        type: "heading",
        key: "activity",
        data: {
          title:
            detail.commentCount > 0
              ? m(
                  msg`${plural({ count: detail.commentCount }, { one: part`Activity · ${{ count: detail.commentCount }} comment`, other: part`Activity · ${{ count: detail.commentCount }} comments` })}`,
                )
              : m(msg("Activity")),
        },
      },
      ...(nextCursor === null
        ? []
        : [
            {
              type: "older" as const,
              key: "older",
              data: { loading: loadingOlder, disabled: busy !== null || !canLoadOlder },
            },
          ]),
      ...(timeline.length === 0 ? [{ type: "empty" as const, key: "empty", data: NO_DATA }] : []),
      ...timeline.map((entry) =>
        entry.kind === "comment"
          ? {
              type: "comment" as const,
              key: `comment:${entry.comment.id}`,
              data: { comment: entry.comment, canReact },
            }
          : {
              type: "event" as const,
              key: `event:${entry.event.id}`,
              data: { event: entry.event, sentence: entry.sentence },
            },
      ),
    ]);
  }, [
    access,
    busy,
    canLoadOlder,
    canReact,
    comments,
    detail,
    detailError,
    detailResult.waiting,
    initialSummary,
    loadingOlder,
    m,
    nextCursor,
    rows,
    shownError,
  ]);

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void pager
      .refresh(appAtomRegistry, () => {
        issues.oweDetailRefresh(appAtomRegistry, detailAtom);
        return executeAtomQuery(appAtomRegistry, detailAtom, {
          refresh: true,
          reportFailure: false,
          reportDefect: false,
        });
      })
      .finally(() => setRefreshing(false));
  };

  const sendComment = async (body: string) => {
    if (access?.comment !== true) return access?.blocked ?? mNow(msg("You cannot comment here."));
    setBusy("comment");
    const failure = commandError(
      await runAtomCommand(
        appAtomRegistry,
        issues.comment,
        { ...target, input: { ...target.input, body } },
        { reportFailure: false },
      ),
    );
    setBusy(null);
    if (failure === null) refreshIssueLists(target.environmentId);
    return failure;
  };

  const url = detail?.url ?? params.url;
  const menuItems: MenuItem[] = [
    ...(access?.edit
      ? [
          {
            id: "edit-title",
            title: m(msg("Edit title")),
            icon: "pencil",
            onPress: () => navigation.push("IssueEdit", { ...params, field: "title" }),
          },
          {
            id: "edit-description",
            title: m(msg("Edit description")),
            icon: "doc.text",
            onPress: () => navigation.push("IssueEdit", { ...params, field: "body" }),
          },
        ]
      : []),
    ...(url
      ? [
          {
            id: "open",
            title: m(msg("Open on the tracker")),
            icon: "arrow.up.right",
            onPress: () => openUrl(url),
          },
          {
            id: "copy-link",
            title: m(msg("Copy link")),
            icon: "link",
            onPress: () => copyText(url),
          },
          {
            id: "share",
            title: m(msg("Share…")),
            icon: "square.and.arrow.up",
            onPress: () => shareUrl(url),
          },
        ]
      : []),
  ];

  const canUseInspector = useCanUseSplitInspector();
  const split = useOptionalSplitView();
  const inspectorConfig: SplitInspectorConfig | null =
    !canUseInspector || detail === null
      ? null
      : {
          active: "details",
          revision: JSON.stringify([
            detail.displayKey,
            detail.host,
            detail.title,
            detail.state,
            detail.author,
            detail.createdAt,
            detail.closedAt,
            detail.labels,
            detail.assignees,
            detail.linkedPullRequests,
            access?.labels,
            access?.assignees,
            access?.states,
            busy,
          ]),
          panes: [
            {
              key: "details",
              title: m(msg("Issue details")),
              render: () => (
                <IssueDetailsInspectorPane
                  detail={detail}
                  access={access}
                  busy={busy === "state"}
                  params={params}
                  moveTo={moveTo}
                  loadOlder={loadOlder}
                />
              ),
            },
          ],
        };
  const toggleDetailsInspector = () => {
    if (split === null) return;
    if (split.isInspectorVisible) split.hideInspector();
    else split.showInspector();
  };

  const showComposer = detail?.capabilities.comment === true;
  const list = (
    <List
      dataSource={rows}
      renderers={renderers}
      estimatedItemSize={100}
      contentPadding={{
        left: insets.left + 16,
        right: insets.right + 16,
        top: 8,
        // KeyboardInset covers the comment composer up to its top edge; leave apps/mobile's 16 pt gap.
        bottom: showComposer ? 16 : 24,
      }}
      refreshControl={{ refreshing, onRefresh: refresh }}
      layout={{ flex: 1 }}
    />
  );
  return (
    <ForgeChangeRequest changeRequest={detail && { provider: detail.tracker, url: detail.url }}>
      <IssueContext.Provider value={{ params, moveTo, loadOlder }}>
        {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
        <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
          <NavigationBar
            title={{
              text: (detail ?? initialSummary)?.displayKey ?? params.issueKey,
              subtitle: connected ? params.scope : m(msg`${{ scope: params.scope }} · Offline`),
            }}
            {...(canUseInspector && detail !== null
              ? {
                  actions: {
                    items: [
                      {
                        id: "details",
                        title: m(msg("Issue details")),
                        systemImage: "info.circle",
                      },
                    ],
                    onSelect: toggleDetailsInspector,
                  },
                }
              : {})}
            menu={{ title: m(msg("Issue actions")), items: menuItems }}
          />
          {showComposer ? (
            // Native keyboard avoidance: the composer (last child) rides the keyboard.
            <KeyboardInset layout={{ flex: 1 }}>
              {list}
              <IssueCommentComposer
                key={detail.url}
                environmentId={target.environmentId}
                issueUrl={detail.url}
                placeholder={
                  access?.comment === true
                    ? m(msg("Leave a comment"))
                    : (access?.blocked ?? m(msg("You cannot comment here.")))
                }
                bottomInset={bottomInset}
                onSend={sendComment}
              />
            </KeyboardInset>
          ) : (
            list
          )}
        </View>
      </IssueContext.Provider>
    </ForgeChangeRequest>
  );
}
