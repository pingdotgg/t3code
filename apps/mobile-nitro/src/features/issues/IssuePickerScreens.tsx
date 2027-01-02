import { useAtomValue } from "@effect/atom-react";
import {
  issueAssigneeSelection,
  issueAssigneesAfterPicks,
  issueLabelsAfterPicks,
  matchingIssueAssignees,
} from "@t3tools/client-runtime/issue-selection";
import {
  hostLabelQuery,
  isSelected,
  labelSearchView,
  toggleSelection,
} from "@t3tools/client-runtime/pull-request-selection";
import type { IssueCandidates } from "@t3tools/contracts/issue";
import { withTextDirectionMark } from "@t3tools/shared/textDirection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError, issues } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { labelColor } from "../forge/ForgeUI.tsx";
import {
  issueAssigneePicksFamily,
  issueLabelPicksFamily,
  issueParamsKey,
  issueTarget,
} from "./issueAccess.ts";
import { IssueCandidatesScreen } from "./IssueCandidatesScreen.tsx";
import { useIssuePicker } from "./useIssuePicker.ts";

export function LabelDot(props: { readonly color: string | null }) {
  const theme = useTheme();
  return (
    <View
      layout={{ width: 12, height: 12 }}
      style={{ background: props.color ?? theme.iconMuted, cornerRadius: 6 }}
    />
  );
}

const NO_SEARCH = Atom.make(AsyncResult.initial<IssueCandidates, never>(false));

/** apps/mobile's IssueLabelsScreen. */
export function IssueLabelsScreen() {
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["IssueLabels"];
  const [query, setQuery] = useState("");
  const picker = useIssuePicker({
    params,
    picksAtom: issueLabelPicksFamily(issueParamsKey(params)),
    field: "labels",
    after: issueLabelsAfterPicks,
    held: (detail) => detail.labels.map((label) => label.name),
    failureTitle: m(msg("Couldn't change labels")),
  });
  const { detail, access, draft } = picker;
  const allowed = access?.labels === true;
  const applied = new Set(detail?.labels.map((label) => label.name));
  const searchable = picker.candidates?.labelSearch;
  const hostQuery = hostLabelQuery(searchable, query.trim());
  const target = issueTarget(params);
  const searchAtom =
    hostQuery === null
      ? NO_SEARCH
      : issues.candidates({ ...target, input: { ...target.input, query: hostQuery } });
  const searchResult = useAtomValue(searchAtom);
  const view = labelSearchView({
    loaded: picker.candidates?.labels,
    searchable,
    query,
    // The bar's search field waits for a pause, so its text is already the settled query.
    debouncedQuery: query.trim(),
    searched: AsyncResult.getOrElse(searchResult, () => null)?.labels,
    search: {
      isPending: searchResult.waiting || searchResult._tag === "Initial",
      error: searchResult._tag === "Failure" ? formatQueryError(searchResult.cause) : null,
    },
  });
  // Host order, not applied-first: re-sorting on toggle would move the row out from under a tap.
  const { candidates } = view;
  return (
    <IssueCandidatesScreen
      title={m(msg("Labels"))}
      subtitle={`${detail?.displayKey ?? params.issueKey} · ${params.scope}`}
      noun="labels"
      query={query}
      onQueryChange={setQuery}
      {...(searchable ? { searchDebounceMs: 250 } : {})}
      candidates={candidates.map((label) => ({
        key: label.name,
        title: label.name,
        ...(label.description ? { subtitle: withTextDirectionMark(label.description) } : {}),
        leading: <LabelDot color={labelColor(label.color)} />,
        selected: isSelected(draft, label.name, applied.has(label.name)),
      }))}
      allowed={allowed}
      notice={
        detail && !allowed
          ? (access?.blocked ?? m(msg("Changing labels needs triage access on this tracker.")))
          : null
      }
      pending={(picker.candidatesPending && picker.candidates === null) || view.pending}
      loadError={picker.candidates ? view.error : picker.candidatesError}
      onRetry={hostQuery === null ? picker.retry : () => appAtomRegistry.refresh(searchAtom)}
      truncated={picker.candidates?.truncated === true}
      onToggle={(name) => {
        const label = candidates.find((entry) => entry.name === name);
        if (label) picker.setDraft(toggleSelection(draft, name, label, applied.has(name)));
      }}
    />
  );
}

/** apps/mobile's IssueAssigneesScreen. */
export function IssueAssigneesScreen() {
  const m = useMessages();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["IssueAssignees"];
  const [query, setQuery] = useState("");
  const picker = useIssuePicker({
    params,
    picksAtom: issueAssigneePicksFamily(issueParamsKey(params)),
    field: "assignees",
    after: issueAssigneesAfterPicks,
    held: (detail) => detail.assignees.map((actor) => actor.login),
    failureTitle: m(msg("Couldn't change assignees")),
  });
  const { detail, access, draft } = picker;
  const allowed = access?.assignees === true;
  const selection = issueAssigneeSelection(detail, draft);
  const candidates = matchingIssueAssignees(
    detail,
    picker.candidates?.assignees ?? null,
    [],
    query,
  );
  return (
    <IssueCandidatesScreen
      title={m(msg("Assignees"))}
      subtitle={`${detail?.displayKey ?? params.issueKey} · ${params.scope}`}
      noun="people"
      query={query}
      onQueryChange={setQuery}
      candidates={candidates.map((candidate) => ({
        key: candidate.id,
        title: candidate.login,
        ...(candidate.name ? { subtitle: candidate.name } : {}),
        leading: candidate.avatarUrl ? (
          <RemoteImage url={candidate.avatarUrl} size={24} />
        ) : (
          <Icon name="person.crop.circle" size={24} color={theme.iconMuted} />
        ),
        selected: selection.selected(candidate),
      }))}
      allowed={allowed}
      notice={
        detail && !allowed
          ? (access?.blocked ?? m(msg("Changing assignees needs triage access on this tracker.")))
          : null
      }
      pending={picker.candidatesPending && picker.candidates === null}
      loadError={picker.candidates ? null : picker.candidatesError}
      onRetry={picker.retry}
      truncated={picker.candidates?.truncated === true}
      onToggle={(id) => {
        const candidate = candidates.find((entry) => entry.id === id);
        if (candidate && detail) picker.setDraft(selection.toggle(candidate));
      }}
    />
  );
}
