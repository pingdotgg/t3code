import { isGitHostTracker } from "@t3tools/client-runtime/issue-launch";
import {
  EnvironmentId,
  IssueTrackerKind,
  type IssueDetail,
  type IssueRelatedRef,
} from "@t3tools/contracts";
import { sortBlockers } from "@t3tools/shared/issueLaunch";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import type { IssueParams } from "./issueAccess.ts";
import { IssueStateGlyph } from "./IssueStateGlyph.tsx";

/**
 * A Linear or Jira sub-issue or blocker can sit in another team or project, named by its
 * `PREFIX-123` key; a git host's sits in the same repository.
 */
function relatedIssueScope(params: Pick<IssueParams, "tracker" | "scope">, key: string): string {
  if (isGitHostTracker(params.tracker)) return params.scope;
  return /^[A-Za-z][A-Za-z0-9_]*-\d+$/u.test(key) ? key.replace(/-\d+$/u, "") : params.scope;
}

function RelatedIssueRow(props: {
  readonly issue: IssueRelatedRef;
  readonly onOpen: (issue: IssueRelatedRef) => void;
}) {
  const theme = useTheme();
  const { issue } = props;
  return (
    <Pressable
      onPress={() => props.onOpen(issue)}
      layout={{ minHeight: 40, flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <IssueStateGlyph state={issue.state} size={14} />
      <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
        {issue.displayKey}
      </Text>
      <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
        {issue.title}
      </Text>
      <Icon name="chevron.right" size={11} color={theme.iconMuted} />
    </Pressable>
  );
}

function FactRow(props: {
  readonly icon: string;
  readonly label?: string;
  readonly value: string;
  readonly mono?: boolean;
  readonly trailingIcon?: string;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const body = (
    <View layout={{ minHeight: 32, flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name={props.icon} size={14} color={theme.iconMuted} />
      {props.label === undefined ? null : (
        <Text fontSize={12} color={theme.secondary}>
          {props.label}
        </Text>
      )}
      <Text
        fontSize={props.mono === true ? 12 : 14}
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {props.value}
      </Text>
      {props.trailingIcon === undefined ? null : (
        <Icon name={props.trailingIcon} size={12} color={theme.iconMuted} />
      )}
    </View>
  );
  return props.onPress === undefined ? body : <Pressable onPress={props.onPress}>{body}</Pressable>;
}

/** apps/mobile's IssueRelations: project, branch, priority, parent and relations, where the tracker reports them. */
export function IssueRelations(props: {
  readonly params: IssueParams;
  readonly detail: IssueDetail;
}) {
  const { params, detail } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const containers = detail.containers ?? [];
  const project = containers.find((container) => container.kind === "project");
  const milestone = containers.find((container) => container.kind === "milestone");
  const groups: Array<readonly [string, ReadonlyArray<IssueRelatedRef>]> = [
    [m(msg("Parent")), detail.parent ? [detail.parent] : []],
    [m(msg("Sub-issues")), detail.subIssues ?? []],
    [m(msg("Blocked by")), sortBlockers(detail.blockedBy ?? [])],
    [m(msg("Blocking")), detail.blocks ?? []],
  ];
  const related = groups.filter(([, issues]) => issues.length > 0);
  if (!project && !detail.branchName && !detail.priorityLabel && related.length === 0) return null;

  const openRelated = (issue: IssueRelatedRef) =>
    navigation.push("Issue", {
      environmentId: params.environmentId,
      projectId: params.projectId,
      tracker: params.tracker,
      ...(params.host ? { host: params.host } : {}),
      scope: relatedIssueScope(params, issue.key),
      issueKey: issue.key,
      title: issue.displayKey,
    });
  const openContainer = () => {
    if (!project) return;
    navigation.push("IssueBrowse", {
      team: {
        environmentId: EnvironmentId.make(params.environmentId),
        projectId: detail.projectId,
        tracker: IssueTrackerKind.make(params.tracker),
        host: params.host,
        scope: params.scope,
      },
      project: { id: project.id, name: project.name },
      ...(milestone ? { milestone: { id: milestone.id, name: milestone.name } } : {}),
    });
  };

  return (
    <View
      layout={{ gap: 8, padding: 12, marginBottom: 20 }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      {project ? (
        <FactRow
          icon="folder.fill"
          value={containers.map((container) => container.name).join(" › ")}
          trailingIcon="chevron.right"
          onPress={openContainer}
        />
      ) : null}
      {detail.branchName ? (
        <FactRow
          icon="arrow.triangle.branch"
          value={detail.branchName}
          mono
          trailingIcon="doc.on.doc"
          onPress={() => copyText(detail.branchName!)}
        />
      ) : null}
      {detail.priorityLabel ? (
        <FactRow icon="chart.bar.xaxis" label={m(msg("Priority"))} value={detail.priorityLabel} />
      ) : null}
      {related.map(([label, issues]) => (
        <View key={label} layout={{ gap: 2 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
            {label}
          </Text>
          {issues.map((issue) => (
            <RelatedIssueRow key={issue.key} issue={issue} onOpen={openRelated} />
          ))}
        </View>
      ))}
    </View>
  );
}
