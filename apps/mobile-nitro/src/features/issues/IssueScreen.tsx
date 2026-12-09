import {
  ISSUE_PROPERTY_PIN_LIMIT,
  isEmptyIssuePropertyValue,
  issuePropertyPinKey,
  pinnedIssueProperties,
  toggleIssuePropertyPin,
  visibleIssueProperties,
} from "@t3tools/client-runtime/issue-properties";
import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { createIssueCommentPager } from "@t3tools/client-runtime/state/issues";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  IssueActor,
  IssueComment,
  IssueDetail,
  IssueEvent,
  IssueEventReference,
  IssueProperty,
  IssueReaction,
  IssueState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, plural, part } from "gt-i18n";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  TextInput,
  View,
} from "nitro-ui-renderer";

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
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl } from "../../ui/uikit.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { CommentComposer, LabelPills, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { ReactionPills } from "../forge/ReactionPills.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { pullRequestStatus, toneColor } from "../pull-requests/pullRequestPresentation.ts";
import {
  type IssueParams,
  issueIdentity,
  issueTarget,
  refreshIssueLists,
  useIssueAccess,
  useIssueConnected,
} from "./issueAccess.ts";
import { IssuePropertyRow } from "./IssuePropertyRow.tsx";
import { issueStatus, issueTimeline } from "./issuePresentation.ts";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

type IssuePane = "summary" | "properties";

type IssueAccess = NonNullable<ReturnType<typeof useIssueAccess>>;

type Rows = {
  identity: {
    readonly detail: IssueDetail;
    readonly access: IssueAccess | null;
    readonly busy: boolean;
    readonly nowMs: number;
    readonly pane?: IssuePane;
  };
  error: { readonly message: string };
  loading: Record<string, never>;
  property: { readonly property: IssueProperty; readonly pins: ReadonlyArray<string> };
  propertySearch: {
    readonly search: string;
    readonly showEmpty: boolean;
    readonly emptyAvailable: boolean;
    readonly visible: number;
    readonly total: number;
  };
  description: { readonly detail: IssueDetail; readonly canReact: boolean };
  linkedPullRequests: { readonly detail: IssueDetail };
  linkedThreads: { readonly detail: IssueDetail };
  workflowRuns: { readonly detail: IssueDetail };
  heading: { readonly title: string };
  older: { readonly loading: boolean; readonly disabled: boolean };
  empty: Record<string, never>;
  comment: { readonly comment: IssueComment; readonly canReact: boolean; readonly nowMs: number };
  event: { readonly event: IssueEvent; readonly sentence: string; readonly nowMs: number };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

const IssueContext = createContext<{
  readonly params: IssueParams;
  readonly moveTo: (state: string) => void;
  readonly loadOlder: () => void;
  readonly selectPane?: (pane: IssuePane) => void;
  readonly selectPropertySearch?: (search: string) => void;
  readonly toggleEmptyProperties?: () => void;
  readonly togglePin?: (id: string) => void;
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
  const { params, selectPane } = useIssueContext();
  const { detail, access, pane } = props;
  const { nowMs } = props;
  return (
    <View layout={{ gap: 12, paddingBottom: 20 }}>
      <StateControl state={detail.state} states={access?.states ?? []} busy={props.busy} />
      <Text
        fontSize={20}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={0}
        lineHeight={28}
      >
        {detail.title}
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Avatar actor={detail.author} size={20} />
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {detail.author?.login ?? m(msg("Unknown author"))}
        </Text>
        <Text fontSize={11} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {detail.closedAt
            ? m(msg`Closed ${{ time: relativeTime(detail.closedAt, nowMs) }} ago`)
            : m(msg`Opened ${{ time: relativeTime(detail.createdAt, nowMs) }} ago`)}
        </Text>
      </View>
      {pane === undefined || selectPane === undefined ? null : (
        <SegmentedControl
          compact
          selected={pane}
          onSelect={selectPane}
          options={[
            { value: "summary", label: m(msg("Summary")) },
            { value: "properties", label: m(msg("Properties")) },
          ]}
        />
      )}
      {pane === "properties" ? null : (
        <>
          {detail.labels.length > 0 || access?.labels === true ? (
            <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <LabelPills labels={detail.labels} />
              {access?.labels === true ? (
                <SmallChip
                  label={
                    detail.labels.length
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
            {detail.assignees.length === 0 ? (
              <Text fontSize={12} color={theme.secondary}>
                {m(msg({ context: "no assignees" })`none`)}
              </Text>
            ) : null}
            {detail.assignees.map((actor) => (
              <View
                key={actor.login}
                layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                <Avatar actor={actor} size={18} />
                <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                  {actor.login}
                </Text>
              </View>
            ))}
            {access?.assignees === true ? (
              <SmallChip
                label={
                  detail.assignees.length
                    ? m(msg({ context: "verb, edits assignees" })`Edit`)
                    : m(msg({ context: "verb, assigns people to an issue" })`Assign`)
                }
                icon="person.badge.plus"
                onPress={() => navigation.push("IssueAssignees", params)}
              />
            ) : null}
          </View>
        </>
      )}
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

/**
 * Before the first read lands. apps/mobile has the list row's summary to show by then; the trial
 * opens issues without it, so the identity block is a placeholder too.
 */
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
  const projects = useAtomValue(environmentProjects.projectsAtom);
  // The trial hides no thread tags, so every linked thread is shown.
  const threads = AsyncResult.getOrElse(relations, () => null)?.threads ?? [];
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
  const { environmentId, input } = issueTarget(params);
  return (
    <WorkflowRunsAbout
      environmentId={environmentId}
      item={{
        subject: props.detail.url,
        issue: { ...input, host: params.host ?? props.detail.host },
      }}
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
          <Text fontSize={11} color={theme.tertiary}>
            {relativeTime(comment.createdAt, props.nowMs)}
          </Text>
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
      <Text fontSize={12} color={theme.secondary} numberOfLines={0} layout={{ flex: 1 }}>
        {`${event.actor?.login ?? m(msg({ context: "an unknown person" })`Someone`)} ${props.sentence}`}
      </Text>
      {source === undefined ? null : <Icon name="arrow.up.right" size={10} color={theme.primary} />}
      <Text fontSize={11} color={theme.tertiary}>
        {relativeTime(event.createdAt, props.nowMs)}
      </Text>
    </View>
  );
  return source === undefined ? (
    row
  ) : (
    <Pressable onPress={() => openSource(source)}>{row}</Pressable>
  );
}

function PropertySearch(props: Rows["propertySearch"]) {
  const m = useMessages();
  const theme = useTheme();
  const { selectPropertySearch, toggleEmptyProperties } = useIssueContext();
  return (
    <View layout={{ gap: 6, paddingBottom: 8 }}>
      <View
        layout={{ paddingLeft: 12, paddingRight: 12 }}
        style={{ background: theme.groupedCard, cornerRadius: 12 }}
      >
        <TextInput
          defaultValue={props.search}
          placeholder={m(msg("Search fields by name or ID"))}
          onTextChanged={(change) => selectPropertySearch?.(change.text)}
          layout={{ height: 42 }}
        />
      </View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          minHeight: 32,
        }}
      >
        <Text fontSize={12} color={theme.secondary}>
          {m(msg`${{ shown: props.visible }} of ${{ total: props.total }}`)}
        </Text>
        {props.emptyAvailable && props.search.trim() === "" ? (
          <Pressable onPress={() => toggleEmptyProperties?.()} layout={{ padding: 8 }}>
            <Text fontSize={13} color={theme.primary}>
              {m(props.showEmpty ? msg("Hide empty fields") : msg("Show empty fields"))}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function PropertyRow({ property, pins }: Rows["property"]) {
  const { togglePin } = useIssueContext();
  const pinned = pins.includes(property.id);
  return (
    <IssuePropertyRow
      property={property}
      pinned={pinned}
      disabled={togglePin === undefined || (!pinned && pins.length >= ISSUE_PROPERTY_PIN_LIMIT)}
      onToggle={(id) => togglePin?.(id)}
    />
  );
}

function propertyRows(
  properties: ReadonlyArray<IssueProperty>,
  pins: ReadonlyArray<string>,
): ListItem<Rows>[] {
  return properties.map((property) => ({
    type: "property",
    key: property.id,
    data: { property, pins },
  }));
}

const renderers: ListRenderers<Rows> = {
  identity: ({ item }) => (
    <Identity
      detail={item.data.detail}
      access={item.data.access}
      busy={item.data.busy}
      nowMs={item.data.nowMs}
      pane={item.data.pane}
    />
  ),
  error: ({ item }) => <ErrorRow message={item.data.message} />,
  loading: () => <IssueSkeleton />,
  property: ({ item }) => <PropertyRow {...item.data} />,
  propertySearch: ({ item }) => <PropertySearch {...item.data} />,
  description: ({ item }) => (
    <Description detail={item.data.detail} canReact={item.data.canReact} />
  ),
  linkedPullRequests: ({ item }) => <LinkedPullRequests detail={item.data.detail} />,
  linkedThreads: ({ item }) => <LinkedThreadsRow detail={item.data.detail} />,
  workflowRuns: ({ item }) => <WorkflowRunsRow detail={item.data.detail} />,
  heading: ({ item }) => <Heading title={item.data.title} />,
  older: ({ item }) => <OlderRow loading={item.data.loading} disabled={item.data.disabled} />,
  empty: () => <EmptyRow />,
  comment: ({ item }) => (
    <CommentRow comment={item.data.comment} canReact={item.data.canReact} nowMs={item.data.nowMs} />
  ),
  event: ({ item }) => (
    <EventRow event={item.data.event} sentence={item.data.sentence} nowMs={item.data.nowMs} />
  ),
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
  readonly nowMs: number;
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
          <Identity detail={detail} access={props.access} busy={props.busy} nowMs={props.nowMs} />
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
  return <IssueRoute params={params} />;
}

function IssueRoute(props: { readonly params: IssueParams }) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom", "left", "right");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params } = props;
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
  const [pane, setPane] = useState<IssuePane>("summary");
  const [propertySearch, setPropertySearch] = useState("");
  const [showEmptyProperties, setShowEmptyProperties] = useState(false);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const pinKey = detail === null ? null : issuePropertyPinKey(detail);
  const pins = useAtomValue(preferencesAtom, (preferences) =>
    pinKey === null ? undefined : preferences.issuePropertyPins[pinKey],
  );
  const togglePin = (id: string) => {
    if (pinKey === null || !preferencesLoaded) return;
    void savePreferences({
      issuePropertyPins: toggleIssuePropertyPin(readPreferences().issuePropertyPins, pinKey, id),
    });
  };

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

  const [rows] = useState(() => createListDataSource<Rows>());
  const canReact = access?.react === true;
  const shownError = mutationError ?? olderCommentsError ?? (detail ? detailError : null);

  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    if (detail === null) {
      rows.replaceData([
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
          : { type: "loading", key: "loading", data: NO_DATA },
      ]);
      return;
    }
    const properties = detail.properties ?? [];
    const identity = {
      type: "identity" as const,
      key: "identity",
      data: {
        detail,
        access,
        busy: busy === "state",
        nowMs,
        ...(properties.length ? { pane } : {}),
      },
    };
    const errorRows =
      shownError === null
        ? []
        : [{ type: "error" as const, key: "error", data: { message: shownError } }];
    if (pane === "properties" && properties.length > 0) {
      const visible = visibleIssueProperties(properties, propertySearch, showEmptyProperties);
      rows.replaceData([
        identity,
        ...errorRows,
        {
          type: "propertySearch",
          key: "property-search",
          data: {
            search: propertySearch,
            showEmpty: showEmptyProperties,
            emptyAvailable: properties.some((property) =>
              isEmptyIssuePropertyValue(property.value),
            ),
            visible: visible.length,
            total: properties.length,
          },
        },
        ...(visible.length === 0
          ? [
              {
                type: "heading" as const,
                key: "no-properties",
                data: { title: m(msg("No fields match.")) },
              },
            ]
          : propertyRows(visible, pins ?? [])),
      ]);
      return;
    }
    const timeline = issueTimeline({ comments, events: detail.events }, m);
    rows.replaceData([
      identity,
      ...propertyRows(pinnedIssueProperties(properties, pins ?? []), pins ?? []),
      ...errorRows,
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
              data: { comment: entry.comment, canReact, nowMs },
            }
          : {
              type: "event" as const,
              key: `event:${entry.event.id}`,
              data: { event: entry.event, sentence: entry.sentence, nowMs },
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
    loadingOlder,
    m,
    nextCursor,
    pane,
    pins,
    propertySearch,
    showEmptyProperties,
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

  const url = detail?.url;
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
          revision: `${detail.displayKey}:${detail.state.name}:${detail.labels.length}:${detail.assignees.length}:${detail.linkedPullRequests.length}:${busy === "state" ? 1 : 0}`,
          panes: [
            {
              key: "details",
              title: m(msg("Issue details")),
              render: () => (
                <IssueDetailsInspectorPane
                  detail={detail}
                  access={access}
                  busy={busy === "state"}
                  nowMs={Date.now()}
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
  const isProperties = pane === "properties" && Boolean(detail?.properties?.length);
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
        bottom: showComposer && !isProperties ? 16 : 24,
      }}
      refreshControl={{ refreshing, onRefresh: refresh }}
      layout={{ flex: 1 }}
    />
  );
  return (
    <IssueContext.Provider
      value={{
        params,
        moveTo,
        loadOlder,
        selectPane: setPane,
        selectPropertySearch: setPropertySearch,
        toggleEmptyProperties: () => setShowEmptyProperties((shown) => !shown),
        togglePin: preferencesLoaded ? togglePin : undefined,
      }}
    >
      {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={{
            text: detail?.displayKey ?? params.issueKey,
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
        {showComposer || isProperties ? (
          // Native keyboard avoidance: the composer (last child) rides the keyboard.
          <KeyboardInset layout={{ flex: 1 }}>
            {list}
            {showComposer ? (
              <CommentComposer
                hidden={isProperties}
                placeholder={
                  access?.comment === true
                    ? m(msg("Leave a comment"))
                    : (access?.blocked ?? m(msg("You cannot comment here.")))
                }
                bottomInset={insets.bottom}
                onSend={sendComment}
              />
            ) : (
              <View layout={{ height: 0 }} />
            )}
          </KeyboardInset>
        ) : (
          list
        )}
      </View>
    </IssueContext.Provider>
  );
}
