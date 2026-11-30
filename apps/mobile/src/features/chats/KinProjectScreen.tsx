import { KIN_RETRY } from "@t3tools/client-runtime/kin/kinAnswers";
import { kinFeedViewer } from "@t3tools/client-runtime/kin/kinChatFeed";
import { KIN_DOCS } from "@t3tools/client-runtime/kin/kinDocs";
import {
  kinProjectLookedUpTo,
  kinProjectSinceLooked,
  type KinSinceLookedView,
} from "@t3tools/client-runtime/kin/kinSinceLooked";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  kinWorkOffline,
  kinWorkOnlyOwner,
  kinWorkRow,
  type KinWorkNames,
} from "@t3tools/client-runtime/kin/kinWork";
import {
  KIN_CLIENTS,
  KIN_PROJECTS,
  KIN_PROJECT_FAILED,
  KIN_PROJECT_GONE,
  KIN_PROJECT_REFUSED,
  KIN_PROJECT_LEAD,
  KIN_PROJECT_SHOWN,
  kinCampaignResultOpens,
  kinProjectPageView,
  kinProjectTasks,
  kinWorkTimeline,
  type KinProjectPageView,
} from "@t3tools/client-runtime/kin/kinWorkClients";
import { kinWorkSend, type KinWorkFormProblem } from "@t3tools/client-runtime/kin/kinWorkForms";
import type { KinWorkLive } from "@t3tools/client-runtime/kin/kinWorkStream";
import {
  EnvironmentId,
  KinOrgId,
  KinRecordKey,
  type KinProjectPage,
  type KinProjectState,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useRef, useState, type ComponentRef, type ReactNode } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import type { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import {
  KinFoldSection,
  KinGateView,
  KinMissingLink,
  KinWorkFrame,
  KinWorkLoading,
  KinWorkPrivateMark,
  KinWorkProblemNotice,
  KinWorkTaskRow,
  KinWorkTimelineLines,
  KinWorkToggleRow,
} from "./components/KinWorkPieces";
import { KinWorkHealthWord } from "./KinWorkLists";
import { KinPlaceLists } from "./KinPlaceLists";
import { KinDocsUnder } from "./KinDocsList";
import { KinCampaignResultsSection } from "./KinMarketing";
import { useKinSectionOn, useKinShell } from "./state/useKinShell";
import { kinSectionOffLine } from "@t3tools/client-runtime/kin/kinShell";
import { KinProjectPeopleSection } from "./KinProjectPeopleScreen";
import { kinClient } from "./state/kinClient";
import { KIN_PINS_COPY } from "@t3tools/client-runtime/kin/kinPins";
import { KinPinToChatSheet } from "./components/KinPinToChatSheet";
import { useKinAskRecord } from "./state/useKinAskRecord";
import { useKinPinActions } from "./state/useKinPins";
import { kinHostConnected, useKinGate } from "./state/useKinHost";
import {
  useKinPinnedProjectLook,
  useKinProjectPage,
  useKinProjectTasks,
  useKinRecordLooked,
  useKinWork,
  useKinWorkDirectory,
  useKinWorkHistory,
  type KinWorkDirectory,
  type KinWorkTarget,
} from "./state/useKinWork";
import { KinAsideNote, KinAttentionSection } from "./KinAttention";
import { KinProjectNoteSection } from "./components/KinProjectNote";
import { KinSinceLookedLine, useKinScreenVisible } from "./components/KinSinceLookedLine";
import { useKinWorkLink } from "./state/kinWorkLink";
import { useKinOpenPlace } from "./state/kinHomeTab";
import { useKinIsOwnerLevel } from "./state/kinChatOnly";

export type KinProjectParams = {
  readonly environmentId: string;
  readonly orgId: string;
  /** The project's short handle, such as `P-3`. */
  readonly project: string;
};

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const decodeKey = Schema.decodeUnknownOption(KinRecordKey);

/** One project: how it is going and why, what is in the way, and its tasks. */
export function KinProjectScreen({ route }: StaticScreenProps<KinProjectParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  const key = Option.getOrNull(decodeKey(route.params.project));
  if (environmentId === null || orgId === null || key === null) {
    return (
      <KinWorkFrame title={KIN_PROJECTS.title} onBack={() => navigation.goBack()}>
        <KinMissingLink
          title="This link doesn't name a project"
          kind="project"
          environmentId={environmentId}
          orgId={orgId}
        />
      </KinWorkFrame>
    );
  }
  return <KinProjectGate key={key} environmentId={environmentId} orgId={orgId} projectKey={key} />;
}

type ProjectTarget = KinWorkTarget & { readonly projectKey: KinRecordKey };

function KinProjectGate(props: ProjectTarget) {
  const navigation = useNavigation();
  const gate = useKinGate(
    kinClient.workRead.permissionStateAtom(props.environmentId),
    props.environmentId,
  );
  // A teammate who follows a link asks the host nothing.
  if (gate !== null) {
    return (
      <KinWorkFrame title={KIN_PROJECTS.title} onBack={() => navigation.goBack()}>
        <KinGateView
          gate={gate}
          refused={kinWorkOnlyOwner("clients")}
          offline={kinWorkOffline("clients")}
          label={KIN_PROJECTS.title}
        />
      </KinWorkFrame>
    );
  }
  return <KinProjectStates {...props} />;
}

function KinProjectStates(props: ProjectTarget) {
  const navigation = useNavigation();
  const target = { environmentId: props.environmentId, orgId: props.orgId };
  const work = useKinWork(target);
  const directory = useKinWorkDirectory(target, true);
  const { state, refresh } = useKinProjectPage(target, props.projectKey);
  if (state._tag === "ready" && work._tag === "ready") {
    return (
      <KinProjectBody
        {...props}
        page={state.value}
        stale={state.stale || work.stale}
        live={work.live}
        directory={directory}
        onRefresh={refresh}
      />
    );
  }
  return (
    <KinWorkFrame title={KIN_PROJECTS.title} onBack={() => navigation.goBack()}>
      {state._tag === "gone" ? (
        <EmptyState variant="plain" {...KIN_PROJECT_GONE} />
      ) : state._tag === "refused" ? (
        <EmptyState variant="plain" {...KIN_PROJECT_REFUSED} />
      ) : work._tag === "refused" ? (
        <EmptyState variant="plain" {...kinWorkOnlyOwner("clients")} />
      ) : work._tag === "offline" ? (
        <EmptyState variant="plain" {...kinWorkOffline("clients")} />
      ) : state._tag === "failed" || work._tag === "failed" ? (
        <EmptyState
          variant="plain"
          {...KIN_PROJECT_FAILED}
          action={<Button tone="secondary" label={KIN_RETRY} onPress={refresh} />}
        />
      ) : (
        <KinWorkLoading label="Loading project" />
      )}
    </KinWorkFrame>
  );
}

function KinProjectBody(
  props: ProjectTarget & {
    readonly page: KinProjectPage;
    readonly stale: boolean;
    readonly live: KinWorkLive;
    readonly directory: KinWorkDirectory;
    readonly onRefresh: () => void;
  },
) {
  const navigation = useNavigation();
  const openRecord = useKinWorkLink();
  const { environmentId, orgId } = props;
  const openPlace = useKinOpenPlace(props);
  const canChange = useAtomValue(kinClient.workProjectUpdate.permissionAtom(environmentId));
  const canNote = useAtomValue(kinClient.workProjectNote.permissionAtom(environmentId));
  const dealsOn = useKinSectionOn(environmentId, "deals");
  const update = useAtomCommand(kinClient.workProjectUpdate, { reportFailure: false });
  const now = new Date(useNowMinuteMs());
  const [problem, setProblem] = useState<KinWorkFormProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [pinning, setPinning] = useState(false);
  const pinActions = useKinPinActions(props);
  const shell = useKinShell(environmentId);
  const ownerLevel = useKinIsOwnerLevel(environmentId);
  const visible = useKinScreenVisible();
  const pinnedLook = useKinPinnedProjectLook(props, props.page);
  const lookedUpTo = kinProjectLookedUpTo(props.page);
  useKinRecordLooked(
    props,
    lookedUpTo === null ? null : { recordId: props.page.project.recordId, upTo: lookedUpTo },
    visible && !props.stale,
  );
  const sinceLooked = kinProjectSinceLooked(
    props.page,
    pinnedLook?.lookedAt,
    pinnedLook?.sinceLooked,
    props.directory.names,
    now,
    { opensHistory: ownerLevel },
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const [changedOpen, setChangedOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const scrollRef = useRef<ComponentRef<typeof ScreenScrollView> | null>(null);
  const changedY = useRef<number | null>(null);
  const view = kinProjectPageView(props.page, props.directory.names, now, shell);
  // A project goes with Clients: opened by its link while that is off, it says so.
  const offLine = kinSectionOffLine(shell, "clients", ownerLevel);
  // A project's lead adds its milestones too; the host checks they still lead it.
  const leads =
    view.lead.personId !== null &&
    view.lead.personId === kinFeedViewer(props.directory.orgs, orgId).personId;

  const change = async (input: {
    readonly state?: KinProjectState;
    readonly sensitive?: boolean;
  }) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const outcome = await kinWorkSend({
      online: () => kinHostConnected(environmentId),
      send: () =>
        update({ environmentId, input: { orgId, key: view.key, rev: view.rev, ...input } }),
      noun: "project",
      name: view.name,
      own: view.key,
    });
    setBusy(false);
    if (outcome.ok) props.onRefresh();
    else {
      setProblem(outcome.problem);
      if (outcome.problem.kind === "conflict") props.onRefresh();
    }
  };
  const asker = useKinAskRecord(props, { key: view.key, title: view.name });
  const canAdd = useAtomValue(kinClient.workCreate.permissionAtom(environmentId));
  const addTask =
    canAdd && view.adds
      ? () =>
          navigation.navigate("KinWorkNew", {
            environmentId,
            orgId,
            project: view.key,
            projectName: view.name,
          })
      : null;
  const openTask = (task: KinRecordKey) =>
    openRecord("KinWorkItem", { environmentId, orgId, task });
  const moreItems = [
    ...(pinActions.canPin
      ? [
          {
            id: "pin-to-chat",
            title: KIN_PINS_COPY.pinToChat,
            subtitle: KIN_PROJECTS.pinLine,
            disabled: busy,
            onPress: () => setPinning(true),
          },
        ]
      : []),
    ...(!canChange
      ? []
      : view.state === "open"
        ? [
            {
              id: "done",
              title: KIN_PROJECTS.done,
              disabled: busy,
              onPress: () => void change({ state: "done" }),
            },
            {
              id: "dropped",
              title: KIN_PROJECTS.drop,
              destructive: true,
              disabled: busy,
              onPress: () => void change({ state: "dropped" }),
            },
          ]
        : [
            {
              id: "open",
              title: KIN_PROJECTS.reopen,
              disabled: busy,
              onPress: () => void change({ state: "open" }),
            },
          ]),
  ];
  const bar = {
    actions: [
      ...asker.actions,
      ...(canChange
        ? [
            {
              accessibilityLabel: KIN_PROJECTS.edit,
              icon: "pencil" as const,
              disabled: busy,
              onPress: () =>
                navigation.navigate("KinProjectForm", {
                  environmentId,
                  orgId,
                  project: view.key,
                }),
            },
          ]
        : []),
      ...(addTask === null
        ? []
        : [{ accessibilityLabel: KIN_PROJECTS.addATask, icon: "plus" as const, onPress: addTask }]),
    ],
    menus: [
      ...asker.menus,
      ...(moreItems.length === 0
        ? []
        : [{ title: "More", icon: "ellipsis" as const, items: moreItems }]),
    ],
  };
  return (
    <>
      <KinWorkFrame
        title="Project"
        onBack={() => navigation.goBack()}
        actions={bar.actions}
        menus={bar.menus}
        scrollRef={scrollRef}
      >
        {offLine === null ? null : (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {offLine}
          </Text>
        )}
        <KinProjectSummary
          view={view}
          sinceLooked={sinceLooked}
          changedOpen={changedOpen}
          onChangedOpenChange={setChangedOpen}
          moreOpen={moreOpen}
          onMoreOpenChange={setMoreOpen}
          onChangedLayout={(y) => {
            changedY.current = y;
          }}
          onOpenSinceLooked={() => {
            if (ownerLevel) setHistoryOpen(true);
            else {
              setMoreOpen(true);
              setChangedOpen(true);
              if (changedY.current !== null) {
                scrollRef.current?.scrollTo({
                  y: Math.max(0, changedY.current - 12),
                  animated: true,
                });
              }
            }
          }}
          problem={problem}
          onDismissProblem={() => setProblem(null)}
          onOpenTask={openTask}
          onOpenClient={(to) => openRecord("KinClient", { environmentId, orgId, party: to })}
          onSeeWaiting={() =>
            openPlace("tasks", { party: null, project: view.ref, view: "waiting" })
          }
          onAddMilestone={
            (canChange || leads) && view.adds && view.state === "open"
              ? () =>
                  navigation.navigate("KinMilestoneForm", {
                    environmentId,
                    orgId,
                    project: view.key,
                  })
              : null
          }
          onChangeLead={
            canChange
              ? () =>
                  navigation.navigate("KinProjectLead", {
                    environmentId,
                    orgId,
                    project: view.key,
                  })
              : null
          }
          privacy={{
            shown: canChange,
            disabled: busy || view.privacy.inherited,
            onChange: (sensitive) => void change({ sensitive }),
          }}
          tasks={
            <KinProjectTasksSection
              environmentId={environmentId}
              orgId={orgId}
              view={view}
              names={props.directory.names}
              now={now}
              onOpenTask={openTask}
              onAddTask={addTask}
              onSeeTasks={(to) => openPlace("tasks", { party: null, project: view.ref, view: to })}
            />
          }
          people={
            <KinProjectPeopleSection
              environmentId={environmentId}
              orgId={orgId}
              view={view}
              shown={KIN_PROJECT_SHOWN.phone.people}
              onChanged={props.onRefresh}
              onChangeLead={
                canChange
                  ? () =>
                      navigation.navigate("KinProjectLead", {
                        environmentId,
                        orgId,
                        project: view.key,
                      })
                  : null
              }
              onAdd={() =>
                navigation.navigate("KinProjectPeople", {
                  environmentId,
                  orgId,
                  project: view.key,
                })
              }
            />
          }
          results={
            props.page.results === undefined ? null : (
              <KinCampaignResultsSection
                results={props.page.results}
                audience={view.audience}
                deals={dealsOn}
                shell={shell}
                onOpen={(id) => {
                  const opened = kinCampaignResultOpens(orgId, view.key, view.name, id);
                  navigation.navigate("KinMarketingList", {
                    environmentId,
                    orgId,
                    title: opened.title,
                    ...(opened.to === "contacts"
                      ? { campaign: view.key }
                      : opened.to === "deals"
                        ? { campaign: view.key, deals: id === "won" ? "won" : "open" }
                        : {
                            cameFrom: opened.filter.cameFrom ?? "",
                            show: id === "prospects" ? "prospects" : "clients",
                          }),
                  });
                }}
              />
            )
          }
          docs={
            <KinDocsUnder
              environmentId={environmentId}
              orgId={orgId}
              names={props.directory.names}
              under={{ project: { key: view.key, title: view.name } }}
              shown={KIN_PROJECT_SHOWN.phone.docs}
            />
          }
          attention={
            <>
              <KinAsideNote
                environmentId={environmentId}
                orgId={orgId}
                record={view.key}
                names={props.directory.names}
              />
              <KinAttentionSection
                environmentId={environmentId}
                orgId={orgId}
                scope={{ type: "project", key: view.key }}
                names={props.directory.names}
                onOpen={(to) => {
                  if (to.type === "record") openTask(to.key);
                }}
              />
            </>
          }
          lists={
            <KinPlaceLists
              environmentId={environmentId}
              orgId={orgId}
              place={{ project: { key: view.key, title: view.name } }}
              seq={props.stale ? null : props.page.seq}
              directory={props.directory}
            />
          }
          note={
            props.page.can?.note === undefined ? null : (
              <KinProjectNoteSection
                environmentId={environmentId}
                orgId={orgId}
                projectKey={view.key}
                note={props.page.note ?? null}
                canEdit={props.page.can.note && canNote}
                onChanged={props.onRefresh}
              />
            )
          }
        />
      </KinWorkFrame>
      {ownerLevel && historyOpen ? (
        <KinProjectHistorySheet
          environmentId={environmentId}
          orgId={orgId}
          projectKey={view.key}
          seq={props.page.seq}
          names={props.directory.names}
          now={now}
          onOpenTask={(key) => {
            setHistoryOpen(false);
            openTask(key);
          }}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}
      {pinning ? (
        <KinPinToChatSheet
          environmentId={environmentId}
          orgId={orgId}
          recordKey={view.key}
          recordTitle={view.name}
          onClose={() => setPinning(false)}
        />
      ) : null}
    </>
  );
}

/** A project's full history for the owner level, opened from the since-looked line. */
function KinProjectHistorySheet(
  props: KinWorkTarget & {
    readonly projectKey: KinRecordKey;
    readonly seq: number;
    readonly names: KinWorkNames;
    readonly now: Date;
    readonly onOpenTask: (key: KinRecordKey) => void;
    readonly onClose: () => void;
  },
) {
  const history = useKinWorkHistory(props, props.projectKey, props.seq);
  return (
    <Sheet title={KIN_CLIENTS.history} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 16, gap: 12 }}
      >
        {history.state.loading ? (
          <KinWorkLoading label={KIN_CLIENTS.history} />
        ) : history.state.failed !== null ? (
          <View className="items-start gap-2">
            <Text textRole="footnote" className="text-foreground-muted">
              {KIN_DOCS.historyFailed}
            </Text>
            <Button
              tone="secondary"
              size="compact"
              label={KIN_RETRY}
              onPress={history.list.refresh}
            />
          </View>
        ) : history.state.records.length === 0 ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {KIN_CLIENTS.noHistory}
          </Text>
        ) : (
          <KinWorkTimelineLines
            lines={kinWorkTimeline(history.state.records, props.names, props.now, props.projectKey)}
            onOpenTask={props.onOpenTask}
          />
        )}
        {history.state.more ? (
          <View className="items-start">
            <Button
              tone="secondary"
              size="compact"
              label={history.state.moreFailed ? KIN_RETRY : KIN_CLIENTS.earlier}
              loading={history.state.loadingMore}
              disabled={history.state.loadingMore}
              onPress={() => void history.list.loadMore()}
            />
          </View>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

/**
 * What a project's page shows of its work: the next milestone and its first open tasks, then one
 * row to the rest in Tasks and one to its done and dropped ones.
 */
function KinProjectTasksSection(
  props: KinWorkTarget & {
    readonly view: KinProjectPageView;
    readonly names: KinWorkNames;
    readonly now: Date;
    readonly onOpenTask: (key: KinRecordKey) => void;
    readonly onAddTask: (() => void) | null;
    readonly onSeeTasks: (view: "open" | "closed") => void;
  },
) {
  const { view } = props;
  const read = useKinProjectTasks(props, view.key, KIN_PROJECT_SHOWN.phone.tasks);
  const tasks = kinProjectTasks(read, view.openTasks);
  const next = view.nextMilestone;
  const none = tasks.open === 0 && view.closedTasks === null;
  return (
    <>
      <ListSection title={none ? KIN_PROJECTS.tasks : KIN_PROJECTS.tasksOpen(tasks.open)}>
        {none && next === null ? <ListRowLayout label={KIN_PROJECTS.noTasks} disabled /> : null}
        {next === null ? null : (
          <ListRow
            icon="flag"
            label={next.title}
            description={`${KIN_PROJECTS.milestone} · ${next.line}`}
            onPress={() => props.onOpenTask(next.key)}
          />
        )}
        {tasks.records.map((record) => (
          <KinWorkTaskRow
            key={record.key}
            inset
            row={kinWorkRow(record, props.names, props.now, { party: null, project: view.ref })}
            saving={false}
            onPress={() => props.onOpenTask(record.key)}
            onAct={null}
          />
        ))}
        {tasks.all === null ? null : (
          <ListActionRow label={tasks.all} onPress={() => props.onSeeTasks("open")} />
        )}
        {props.onAddTask === null ? null : (
          <ListActionRow
            icon="plus"
            label={none ? KIN_PROJECTS.addFirstTask : KIN_PROJECTS.addATask}
            onPress={props.onAddTask}
          />
        )}
      </ListSection>
      {view.closedTasks === null ? null : (
        <KinFoldSection
          title={view.closedTasks.label}
          summary={view.closedTasks.detail}
          onOpen={() => props.onSeeTasks("closed")}
        />
      )}
    </>
  );
}

/** Everything about the project. Health is shown and never set here. */
function KinProjectSummary(props: {
  readonly view: KinProjectPageView;
  readonly sinceLooked: KinSinceLookedView | null;
  readonly changedOpen: boolean;
  readonly onChangedOpenChange: (open: boolean) => void;
  readonly moreOpen: boolean;
  readonly onMoreOpenChange: (open: boolean) => void;
  readonly onChangedLayout: (y: number) => void;
  readonly onOpenSinceLooked: () => void;
  readonly problem: KinWorkFormProblem | null;
  readonly onDismissProblem: () => void;
  readonly onOpenTask: (key: KinRecordKey) => void;
  readonly onOpenClient: (key: KinRecordKey) => void;
  readonly onAddMilestone: (() => void) | null;
  /** Opens Tasks narrowed to the project's waiting tasks. */
  readonly onSeeWaiting: () => void;
  /** The owner's way to pick who leads it; null for anyone else. */
  readonly onChangeLead: (() => void) | null;
  /** The owner's switch; anyone else sees only the private mark. */
  readonly privacy: {
    readonly shown: boolean;
    readonly disabled: boolean;
    readonly onChange: (on: boolean) => void;
  };
  /** The next milestone and the first open tasks. */
  readonly tasks: ReactNode;
  /** The docs linked to the project. */
  readonly docs: ReactNode;
  /** Who is on it, and the ways to change that. */
  readonly people: ReactNode;
  /** A campaign's results, for a reader with Clients. */
  readonly results: ReactNode;
  /** What needs attention here, and the reader's own aside. */
  readonly attention: ReactNode;
  /** The lists agents set up, narrowed to this project. */
  readonly lists: ReactNode;
  /** Its note for every task, behind More. */
  readonly note: ReactNode;
}) {
  const { view } = props;
  const { party } = view;
  const count = KIN_PROJECTS.count;
  const leadRow = view.people.some((row) => row.lead);
  return (
    <>
      <View className="gap-1 px-2">
        <View className="flex-row items-start justify-between gap-3">
          <Text
            textRole="headline"
            accessibilityRole="header"
            className="min-w-0 flex-1 font-t3-bold text-foreground"
          >
            {view.name}
          </Text>
          {view.health === null ? (
            <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
              {view.closed}
            </Text>
          ) : (
            <KinWorkHealthWord health={view.health} />
          )}
        </View>
        <Text textRole="footnote" className="text-foreground-muted">
          {party == null ? null : (
            <Text
              textRole="footnote"
              accessibilityRole="link"
              className="text-primary-text"
              onPress={() => props.onOpenClient(party.key)}
            >
              {party.title}
            </Text>
          )}
          {[party == null ? null : "", view.kind, view.target, view.ledBy]
            .filter((part) => part != null)
            .join(" · ")}
        </Text>
        {view.terms === null ? null : (
          <Text textRole="footnote" className="text-foreground-muted">
            {view.terms}
          </Text>
        )}
        {view.privacy.private ? <KinWorkPrivateMark /> : null}
        {view.progress === null ? null : (
          <View className="flex-row items-center gap-3 pt-1">
            <Text textRole="footnote" className="text-foreground tabular-nums">
              {view.progress.line}
            </Text>
            <View className="h-1 flex-1 overflow-hidden rounded-full bg-subtle">
              <View
                className="h-full rounded-full bg-primary"
                style={{ width: `${Math.round(view.progress.share * 100)}%` }}
              />
            </View>
          </View>
        )}
        {view.why.map((line) => (
          <Text key={line} textRole="body" className="text-foreground">
            {line}
          </Text>
        ))}
        <KinSinceLookedLine view={props.sinceLooked} onPress={props.onOpenSinceLooked} />
      </View>
      {props.problem === null ? null : (
        <KinWorkProblemNotice problem={props.problem} onDismiss={props.onDismissProblem} />
      )}
      {props.results}
      {props.attention}
      {view.specChanged.length === 0 ? null : (
        <ListSection title={KIN_PROJECTS.specChanged}>
          {view.specChanged.map((row) => (
            <ListRow
              key={row.key}
              label={row.title}
              description={row.line}
              onPress={() => props.onOpenTask(row.key)}
            />
          ))}
        </ListSection>
      )}
      {props.tasks}
      {view.blocked.length === 0 ? null : (
        <ListSection title={KIN_PROJECTS.blocked}>
          {view.blocked.map((row) => (
            <ListRow
              key={row.key}
              label={row.title}
              description={row.line}
              onPress={() => props.onOpenTask(row.key)}
            />
          ))}
          {view.blockedMore === null ? null : (
            <ListActionRow label={view.blockedMore} onPress={props.onSeeWaiting} />
          )}
        </ListSection>
      )}
      {leadRow ? null : (
        <ListSection title={KIN_PROJECT_LEAD.title}>
          {props.onChangeLead === null ? (
            <ListRowLayout label={view.lead.name} />
          ) : (
            <ListRow
              icon="person.crop.circle"
              label={view.lead.name}
              detail={KIN_PROJECT_LEAD.change}
              onPress={props.onChangeLead}
            />
          )}
        </ListSection>
      )}
      {props.people}
      {props.docs}
      {view.money.length === 0 ? null : (
        <KinFoldSection title={KIN_PROJECTS.money} summary={view.moneyLine?.text ?? null}>
          {view.money.map((line) => (
            <ListRowLayout key={line.label} label={line.label} detail={line.value} />
          ))}
        </KinFoldSection>
      )}
      {view.pullRequests.length === 0 ? null : (
        <KinFoldSection
          title={KIN_PROJECTS.pullRequests}
          summary={String(view.pullRequests.length)}
        >
          {view.pullRequests.map((pull) => {
            const { href } = pull;
            return href === null ? (
              <ListRow
                key={pull.key}
                icon={PullRequestGlyph.pullRequest}
                label={pull.label}
                description={pull.title}
                onPress={() => props.onOpenTask(pull.task)}
              />
            ) : (
              <ListActionRow
                key={pull.key}
                icon={PullRequestGlyph.pullRequest}
                label={pull.label}
                description={pull.title}
                onPress={() => void tryOpenExternalUrl(href, "pull-request")}
              />
            );
          })}
        </KinFoldSection>
      )}
      {view.meetings.length === 0 ? null : (
        <KinFoldSection
          title={KIN_PROJECTS.meetings}
          summary={count(view.meetings.length, "meeting", "meetings")}
        >
          {view.meetings.map((row) => (
            <KinWorkTaskRow
              key={row.key}
              inset
              row={row}
              saving={false}
              onPress={() => props.onOpenTask(row.key)}
              onAct={null}
            />
          ))}
        </KinFoldSection>
      )}
      {props.lists}
      <KinFoldSection
        title={KIN_PROJECTS.more}
        summary={KIN_PROJECTS.moreHint}
        open={props.moreOpen}
        onOpenChange={props.onMoreOpenChange}
      />
      {!props.moreOpen ? null : (
        <>
          <ListSection
            title={KIN_PROJECTS.milestones}
            {...(view.milestones.length === 0 ? {} : { footer: KIN_PROJECTS.milestoneHint })}
          >
            {view.milestones.length === 0 ? (
              <ListRowLayout
                label={
                  props.onAddMilestone === null
                    ? KIN_PROJECTS.noMilestones
                    : KIN_PROJECTS.noMilestonesAdd
                }
                disabled
              />
            ) : (
              view.milestones.map((row) => (
                <ListRow
                  key={row.key}
                  label={row.title}
                  description={row.line}
                  {...(row.badge === null && !row.next
                    ? {}
                    : { detail: row.badge ?? KIN_PROJECTS.nextMilestone })}
                  onPress={() => props.onOpenTask(row.key)}
                />
              ))
            )}
            {props.onAddMilestone === null ? null : (
              <ListActionRow
                icon="plus"
                label={KIN_PROJECTS.addMilestone}
                onPress={props.onAddMilestone}
              />
            )}
          </ListSection>
          {props.note}
          <View
            onLayout={(event) => {
              props.onChangedLayout(event.nativeEvent.layout.y);
            }}
          >
            <KinFoldSection
              title={KIN_PROJECTS.changed}
              open={props.changedOpen}
              onOpenChange={props.onChangedOpenChange}
              summary={
                view.changed.length === 0
                  ? KIN_PROJECTS.nothingChanged
                  : count(view.changed.length, "change", "changes")
              }
            >
              {view.changed.length === 0 ? null : (
                <View className="gap-2 bg-grouped-card px-4 py-3">
                  <KinWorkTimelineLines lines={view.changed} onOpenTask={props.onOpenTask} />
                  {view.changedMore === null ? null : (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {view.changedMore}
                    </Text>
                  )}
                </View>
              )}
            </KinFoldSection>
          </View>
          {!props.privacy.shown && view.repos.length === 0 && view.notes === null ? null : (
            <ListSection title={KIN_PROJECTS.details}>
              {view.repos.length === 0 ? null : (
                <View className="gap-1 bg-grouped-card px-4 py-3">
                  <Text textRole="footnote" className="text-foreground-muted">
                    {KIN_PROJECTS.code}
                  </Text>
                  <Text textRole="body" selectable className="text-foreground">
                    {view.repos.join("\n")}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {KIN_PROJECTS.codeHint}
                  </Text>
                </View>
              )}
              {view.notes === null ? null : (
                <View className="gap-2 bg-grouped-card px-4 py-3">
                  <Text textRole="footnote" className="text-foreground-muted">
                    {KIN_PROJECTS.notes}
                  </Text>
                  <Text textRole="body" selectable className="text-foreground">
                    {view.notes}
                  </Text>
                </View>
              )}
              {props.privacy.shown ? (
                <KinWorkToggleRow
                  icon="lock"
                  label={KIN_PROJECTS.privateLabel}
                  description={view.privacy.note}
                  value={view.privacy.private}
                  disabled={props.privacy.disabled}
                  onValueChange={props.privacy.onChange}
                />
              ) : null}
            </ListSection>
          )}
        </>
      )}
    </>
  );
}
