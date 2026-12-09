import { useAtom, useAtomValue } from "@effect/atom-react";
import { issueAssigneeSearchView } from "@t3tools/client-runtime/issue-selection";
import { unofferedIssueFilters } from "@t3tools/client-runtime/issue-list";
import { foldSearchText } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";

import { useDebouncedValue } from "../../lib/useDebouncedValue.ts";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { mergedIssueCandidates } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { labelColor } from "../forge/ForgeUI.tsx";
import { IssueCandidatesScreen } from "./IssueCandidatesScreen.tsx";
import { issueListFiltersAtom } from "./issueListFilters.ts";
import { LabelDot } from "./IssuePickerScreens.tsx";

const matches = (needle: string, ...fields: ReadonlyArray<string | null | undefined>) =>
  needle.length === 0 ||
  fields.some((field) => field != null && foldSearchText(field).includes(needle));

/** apps/mobile's IssueFilterSearchScreen: every listed scope's labels or people, for the list filter. */
export function IssueFilterSearchScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { kind, scopes } = useRoute().params as DetailRoutes["IssueFilterSearch"];
  const known = useAtomValue(mergedIssueCandidates.atom(scopes));
  const [filters, setFilters] = useAtom(issueListFiltersAtom);
  const [query, setQuery] = useState("");
  const needle = foldSearchText(query.trim());
  const labels = kind === "labels";
  const unoffered = unofferedIssueFilters(filters, known);
  const queryText = useDebouncedValue(query.trim(), 250);
  const searchScopes =
    labels || queryText === ""
      ? []
      : known.assigneeSearch.map((target) => ({
          ...target,
          input: { ...target.input, query: queryText },
        }));
  const search = useAtomValue(mergedIssueCandidates.atom(searchScopes));
  const people = issueAssigneeSearchView({
    loaded: known.assignees,
    searchable: !labels && known.assigneeSearch.length > 0,
    query,
    debouncedQuery: queryText,
    search: { data: search, error: search.error, isPending: search.isPending },
  });
  const assigneesByLogin = new Map(people.candidates.map((actor) => [actor.login, actor]));
  const held = unoffered.assignee;
  if (held && !assigneesByLogin.has(held.login) && matches(needle, held.login, held.name)) {
    assigneesByLogin.set(held.login, { ...held, id: held.login, avatarUrl: null });
  }
  const answerIsCurrent = !labels && query.trim() === queryText && queryText !== "";
  const loadError = people.error ?? known.error;
  const candidates = labels
    ? [
        ...unoffered.labels.map((name) => ({ name, description: null, color: null })),
        ...known.labels,
      ]
        .filter((label) => matches(needle, label.name, label.description))
        .map((label) => ({
          key: label.name,
          title: label.name,
          ...(label.description ? { subtitle: label.description } : {}),
          leading: <LabelDot color={labelColor(label.color)} />,
          selected: filters.labels.includes(label.name),
        }))
    : [...assigneesByLogin.values()].map((actor) => ({
        key: actor.login,
        title: actor.login,
        ...(actor.name ? { subtitle: actor.name } : {}),
        leading: actor.avatarUrl ? (
          <RemoteImage url={actor.avatarUrl} size={24} />
        ) : (
          <Icon name="person.crop.circle" size={24} color={theme.iconMuted} />
        ),
        selected: filters.assignee?.login === actor.login,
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
      notice={
        candidates.length > 0 ? (known.error ?? (answerIsCurrent ? search.error : null)) : null
      }
      pending={(known.isPending && !loaded) || (!labels && people.pending)}
      loadError={loadError}
      onRetry={() => {
        mergedIssueCandidates.retry(appAtomRegistry, scopes);
        if (answerIsCurrent) mergedIssueCandidates.retry(appAtomRegistry, searchScopes);
      }}
      truncated={known.truncated || (answerIsCurrent && search.truncated)}
      onToggle={(key) => {
        if (labels) {
          setFilters({
            ...filters,
            labels: filters.labels.includes(key)
              ? filters.labels.filter((name) => name !== key)
              : [...filters.labels, key].slice(0, 20),
          });
          return;
        }
        const actor = assigneesByLogin.get(key);
        setFilters({
          ...filters,
          assignee:
            filters.assignee?.login === key || !actor
              ? null
              : { login: actor.login, name: actor.name },
        });
        navigation.goBack();
      }}
    />
  );
}
