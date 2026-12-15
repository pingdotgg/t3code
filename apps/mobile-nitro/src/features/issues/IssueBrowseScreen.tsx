import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  appendIssueBrowseEntries,
  issueBrowseTeamKey,
  issueContainerProgressLabel,
  type IssueBrowseTeam,
  nestIssueBrowseEntries,
  splitIssueContainers,
} from "@t3tools/client-runtime/issue-browse";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  IssueBrowseEntry,
  IssueBrowseInput,
  IssueBrowseResult,
  IssueContainer,
  IssueListState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, type Msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  forgeEnvironmentsAtom,
  formatQueryError,
  issues,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { filterGroup, filterMenu, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { IssueListRow } from "./IssueListRow.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

type Crumb = NonNullable<DetailRoutes["IssueBrowse"]["project"]>;
type Navigation = StackNavigationProp<DetailRoutes>;

const STATES: ReadonlyArray<{ value: IssueListState; label: string | Msg }> = [
  { value: "open", label: msg({ context: "issue state" })`Open` },
  { value: "closed", label: msg({ context: "issue state" })`Closed` },
  { value: "all", label: msg("All states") },
];

/** apps/mobile's IssueBrowse: the teams, a team's projects, a project, or a milestone. */
export function IssueBrowseScreen() {
  const { teams, team, project, milestone } = useRoute().params as DetailRoutes["IssueBrowse"];
  if (team === undefined) return <IssueBrowseTeams teams={teams ?? []} />;
  return (
    <IssueBrowseLevel
      key={`${issueBrowseTeamKey(team)} ${project?.id ?? ""} ${milestone?.id ?? ""}`}
      team={team}
      project={project}
      milestone={milestone}
    />
  );
}

/**
 * The Issues tab's own page while git hosts are hidden: the teams, or the only team's projects,
 * under the tab's bar instead of a pushed screen.
 */
export function IssueBrowseHome(props: {
  readonly teams: ReadonlyArray<IssueBrowseTeam>;
  readonly pending: boolean;
  readonly error: string | null;
  readonly header: ReactNode;
}) {
  const [only] = props.teams.length === 1 ? props.teams : [];
  if (only !== undefined) {
    return (
      <IssueBrowseLevel
        key={issueBrowseTeamKey(only)}
        team={only}
        project={undefined}
        milestone={undefined}
        header={props.header}
      />
    );
  }
  return (
    <IssueBrowseTeams
      teams={props.teams}
      header={props.header}
      pending={props.pending}
      error={props.error}
    />
  );
}

function SectionHeading(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={15} color={theme.muted} layout={{ paddingLeft: 20, paddingBottom: 4 }}>
      {props.children}
    </Text>
  );
}

function IssueBrowseTeams(props: {
  readonly teams: ReadonlyArray<IssueBrowseTeam>;
  /** Set when the Issues tab shows the teams itself, in place of the screen's bar. */
  readonly header?: ReactNode;
  readonly pending?: boolean;
  readonly error?: string | null;
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const several = new Set(props.teams.map((team) => team.environmentId)).size > 1;
  const detail = (team: IssueBrowseTeam) => {
    const environment = several
      ? environments.find((candidate) => candidate.environmentId === team.environmentId)?.label
      : undefined;
    const parts = [team.name ? team.scope : null, environment].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : undefined;
  };
  return (
    <View layout={{ flex: 1 }}>
      {props.header === undefined ? (
        <NavigationBar title={{ text: m(msg("Projects")), subtitle: m(msg("Choose a team")) }} />
      ) : null}
      <ScrollPage paddingTop={props.header === undefined ? 16 : 0} paddingBottom={24}>
        {props.header === undefined ? null : <View key="header">{props.header}</View>}
        {props.teams.length === 0 ? (
          props.pending === true ? (
            <View key="pending" layout={{ alignItems: "center", paddingTop: 48 }}>
              <ActivityIndicator />
            </View>
          ) : (
            <ListMessage
              key="empty"
              icon="person.2"
              title={props.error ? m(msg("Couldn't load teams")) : m(msg("Nothing to browse"))}
              detail={
                props.error ??
                m(
                  msg(
                    "Connect Linear in a computer's Settings → Source control & issues to browse its teams.",
                  ),
                )
              }
            />
          )
        ) : (
          <View key="teams" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <GroupedSection>
              {props.teams.map((team) => {
                const subtitle = detail(team);
                return (
                  <GroupedRow
                    key={issueBrowseTeamKey(team)}
                    icon="person.2"
                    title={team.name ?? team.scope}
                    {...(subtitle === undefined ? {} : { subtitle })}
                    chevron
                    onPress={() => navigation.push("IssueBrowse", { team })}
                  />
                );
              })}
            </GroupedSection>
          </View>
        )}
      </ScrollPage>
    </View>
  );
}

/** "2026-12-01" as a local day; `Date.parse` would read it as UTC midnight. */
function formatTargetDate(targetDate: string | null) {
  if (!targetDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(targetDate);
  const date = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(targetDate);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function containerDetail(container: IssueContainer, m: MessageResolver) {
  const target = formatTargetDate(container.targetDate);
  const parts = [
    container.status,
    issueContainerProgressLabel(container.progress),
    target ? m(msg`Target ${{ date: target }}`) : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

interface HeldPages {
  readonly seed: IssueBrowseResult;
  readonly entries: ReadonlyArray<IssueBrowseEntry>;
  readonly cursor: string | null;
  readonly error: string | null;
}

function IssueBrowseLevel(props: {
  readonly team: IssueBrowseTeam;
  readonly project: Crumb | undefined;
  readonly milestone: Crumb | undefined;
  readonly header?: ReactNode;
}) {
  const { team, project, milestone } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const splitRole = useSplitRole();
  const [state, setState] = useState<IssueListState>("open");
  const [showCompleted, setShowCompleted] = useState(false);
  const [pulled, setPulled] = useState(false);
  const container = milestone
    ? ({ kind: "milestone", id: milestone.id } as const)
    : project
      ? ({ kind: "project", id: project.id } as const)
      : undefined;
  const input: IssueBrowseInput = {
    projectId: team.projectId,
    tracker: team.tracker,
    ...(team.host ? { host: team.host } : {}),
    scope: team.scope,
    ...(container ? { container } : {}),
    state,
  };
  const browseAtom = issues.browse({ environmentId: team.environmentId, input });
  const result = useAtomValue(browseAtom);
  const refreshBrowse = useAtomRefresh(browseAtom);
  // The pull-to-refresh spinner follows the read it started.
  if (pulled && !result.waiting) setPulled(false);
  const first = AsyncResult.getOrElse(result, () => null);
  const loadError = result._tag === "Failure" ? formatQueryError(result.cause, m) : null;

  // Later pages hang off the first page they continued; a fresh first page starts over.
  const [more, setMore] = useState<HeldPages | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const held = first && more?.seed === first ? more : null;
  const entries = first ? appendIssueBrowseEntries(first.entries, held?.entries ?? []) : [];
  const nextCursor = first ? (held ? held.cursor : first.nextCursor) : null;
  const { active, completed } = splitIssueContainers(first?.containers ?? []);
  const nested = nestIssueBrowseEntries(entries);

  const loadMore = async () => {
    if (!first || nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    const page = await runAtomCommand(
      appAtomRegistry,
      issues.browsePage,
      { environmentId: team.environmentId, input: { ...input, cursor: nextCursor } },
      { reportFailure: false },
    );
    setLoadingMore(false);
    if (page._tag !== "Success") {
      setMore({
        seed: first,
        entries: held?.entries ?? [],
        cursor: nextCursor,
        error: commandError(page, m) ?? m(msg("The next page failed.")),
      });
      return;
    }
    setMore({
      seed: first,
      entries: appendIssueBrowseEntries(held?.entries ?? [], page.value.entries),
      cursor: page.value.nextCursor,
      error: null,
    });
  };

  const openContainer = (next: IssueContainer) =>
    navigation.push(
      "IssueBrowse",
      next.kind === "project"
        ? { team, project: { id: next.id, name: next.name } }
        : { team, ...(project ? { project } : {}), milestone: { id: next.id, name: next.name } },
    );
  const openIssue = (entry: IssueBrowseEntry) =>
    selectSplitDetail<DetailRoutes, "Issue">(navigation, splitRole, "Issue", {
      environmentId: team.environmentId,
      projectId: entry.projectId,
      tracker: entry.tracker,
      host: entry.host,
      scope: entry.scope,
      issueKey: entry.key,
      title: entry.displayKey,
    });

  const containerRows = (containers: ReadonlyArray<IssueContainer>) =>
    containers.map((item) => {
      const detail = containerDetail(item, m);
      return (
        <GroupedRow
          key={`${item.kind}:${item.id}`}
          icon={item.kind === "project" ? "folder.fill" : "circle.dashed.inset.filled"}
          iconColor={theme.iconMuted}
          title={item.name}
          {...(detail === undefined ? {} : { subtitle: detail })}
          chevron
          onPress={() => openContainer(item)}
        />
      );
    });
  const teamName = team.name ?? team.scope;
  const title = milestone?.name ?? project?.name ?? teamName;
  const subtitle =
    milestone && project
      ? `${teamName} › ${project.name}`
      : project
        ? teamName
        : m(msg("Projects"));
  const states = STATES.map((option) => ({ value: option.value, label: m(option.label) }));
  const nowMs = useNowMinuteMs();

  const body: ReactNode = !first ? (
    loadError !== null && !result.waiting ? (
      <ListMessage
        key="error"
        icon="exclamationmark.triangle"
        title={project ? m(msg("Couldn't load this project")) : m(msg("Couldn't load projects"))}
        detail={loadError}
      />
    ) : (
      <View key="pending" layout={{ alignItems: "center", paddingTop: 48 }}>
        <ActivityIndicator />
      </View>
    )
  ) : (
    <>
      {active.length > 0 || completed.length > 0 ? (
        <View key="containers" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
          <GroupedSection title={project ? m(msg("Milestones")) : m(msg("Projects"))}>
            {containerRows(active)}
            {completed.length > 0 ? (
              <GroupedRow
                key="completed"
                icon={showCompleted ? "chevron.down" : "chevron.right"}
                iconColor={theme.iconMuted}
                title={m(msg`Completed (${{ count: completed.length }})`)}
                tint={theme.secondary}
                onPress={() => setShowCompleted(!showCompleted)}
              />
            ) : null}
            {showCompleted ? containerRows(completed) : null}
          </GroupedSection>
        </View>
      ) : null}
      {container ? (
        <>
          <SectionHeading key="issues-heading">
            {milestone ? m(msg("Issues")) : m(msg("No milestone"))}
          </SectionHeading>
          {nested.length === 0 ? (
            <Text
              key="no-issues"
              fontSize={15}
              color={theme.secondary}
              layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 8 }}
            >
              {state === "open"
                ? m(msg("No open issues here."))
                : state === "closed"
                  ? m(msg("No closed issues here."))
                  : m(msg("No issues here."))}
            </Text>
          ) : null}
          {nested.map(({ entry, depth }) => (
            <IssueListRow
              key={entry.key}
              entry={{ ...entry, environmentId: team.environmentId }}
              nowMs={nowMs}
              selected={false}
              depth={depth}
              subIssueCount={entry.subIssueCount}
              blocked={entry.blocked}
              onPress={() => openIssue(entry)}
            />
          ))}
          {held?.error ? (
            <Text
              key="more-error"
              fontSize={13}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 12 }}
            >
              {held.error}
            </Text>
          ) : null}
          {nextCursor !== null ? (
            <TextButton
              key="more"
              label={held?.error ? m(msg("Try again")) : m(msg("Load more"))}
              busy={loadingMore}
              onPress={() => void loadMore()}
            />
          ) : null}
        </>
      ) : active.length === 0 && completed.length === 0 ? (
        <ListMessage
          key="no-projects"
          icon="folder.fill"
          title={m(msg("No projects"))}
          detail={m(msg`${{ team: teamName }} has no projects yet.`)}
        />
      ) : null}
    </>
  );

  const stateGroup = filterGroup(m(msg("Issue state")), states, state, setState);
  return (
    <View layout={{ flex: 1 }}>
      {props.header === undefined ? (
        <NavigationBar
          title={{ text: title, subtitle }}
          {...(container ? { filters: filterMenu([stateGroup]) } : {})}
        />
      ) : null}
      <ScrollPage
        paddingTop={props.header === undefined ? 16 : 0}
        paddingBottom={24}
        refreshControl={{
          refreshing: pulled,
          onRefresh: () => {
            if (pulled) return;
            setPulled(true);
            refreshBrowse();
          },
        }}
      >
        {props.header === undefined ? null : <View key="header">{props.header}</View>}
        {body}
      </ScrollPage>
    </View>
  );
}
