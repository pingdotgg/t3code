import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  hasIssueFilterLabel,
  matchesIssueFilterQuery,
  sameIssueFilterValue,
  toggleIssueFilterAssignee,
  toggleIssueFilterLabel,
  unofferedIssueFilters,
} from "@t3tools/client-runtime/issue-list";
import { withTextDirectionMark } from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError, mergedIssueCandidates } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { labelColor } from "../forge/ForgeUI.tsx";
import { IssueCandidatesScreen } from "./IssueCandidatesScreen.tsx";
import { issueListFiltersAtom } from "./issueListFilters.ts";
import { LabelDot } from "./IssuePickerScreens.tsx";

/** apps/mobile's IssueFilterSearchScreen: every listed scope's labels or people, for the list filter. */
export function IssueFilterSearchScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { kind, scopes } = useRoute().params as DetailRoutes["IssueFilterSearch"];
  const known = useAtomValue(mergedIssueCandidates.atom(scopes));
  const error = known.failure === null ? null : formatQueryError(known.failure, m);
  const [filters, setFilters] = useAtom(issueListFiltersAtom);
  const [query, setQuery] = useState("");
  const needle = query.trim();
  const labels = kind === "labels";
  const unoffered = unofferedIssueFilters(filters, known);
  const candidates = labels
    ? [
        ...unoffered.labels.map((name) => ({ name, description: null, color: null })),
        ...known.labels,
      ]
        .filter((label) => matchesIssueFilterQuery(needle, label.name, label.description))
        .map((label) => ({
          key: label.name,
          title: label.name,
          ...(label.description ? { subtitle: withTextDirectionMark(label.description) } : {}),
          leading: <LabelDot color={labelColor(label.color)} />,
          selected: hasIssueFilterLabel(filters.labels, label.name),
        }))
    : [
        ...(unoffered.assignee ? [{ ...unoffered.assignee, avatarUrl: null }] : []),
        ...known.assignees,
      ]
        .filter((actor) => matchesIssueFilterQuery(needle, actor.login, actor.name))
        .map((actor) => ({
          key: actor.login,
          title: actor.login,
          ...(actor.name ? { subtitle: actor.name } : {}),
          leading: actor.avatarUrl ? (
            <RemoteImage url={actor.avatarUrl} size={24} />
          ) : (
            <Icon name="person.crop.circle" size={24} color={theme.iconMuted} />
          ),
          selected: sameIssueFilterValue(filters.assignee?.login, actor.login),
        }));
  const loaded = labels ? known.labels.length > 0 : known.assignees.length > 0;
  return (
    <IssueCandidatesScreen
      title={labels ? m(msg("Filter by label")) : m(msg("Filter by assignee"))}
      noun={labels ? "labels" : "people"}
      query={query}
      onQueryChange={setQuery}
      candidates={candidates}
      allowed
      notice={candidates.length > 0 ? error : null}
      pending={known.isPending && !loaded}
      loadError={error}
      onRetry={() => mergedIssueCandidates.retry(appAtomRegistry, scopes)}
      truncated={known.truncated}
      onToggle={(key) => {
        if (labels) {
          setFilters({
            ...filters,
            labels: toggleIssueFilterLabel(filters.labels, key),
          });
          return;
        }
        setFilters({
          ...filters,
          assignee: toggleIssueFilterAssignee(filters.assignee, key, known.assignees),
        });
        navigation.goBack();
      }}
    />
  );
}
