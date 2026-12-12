import { useAtomValue } from "@effect/atom-react";
import {
  issueAssigneeHeld,
  issueAssigneeSearchView,
  issueAssigneesAfterPicks,
  issueLabelsAfterPicks,
  matchingIssueLabels,
} from "@t3tools/client-runtime/issue-selection";
import { isSelected, toggleSelection } from "@t3tools/client-runtime/pull-request-selection";
import type { IssueCandidates } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useDebouncedValue } from "../../lib/useDebouncedValue.ts";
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
  // Host order, not applied-first: re-sorting on toggle would move the row out from under a tap.
  const candidates = matchingIssueLabels(picker.candidates?.labels ?? [], query);
  return (
    <IssueCandidatesScreen
      title={m(msg("Labels"))}
      subtitle={`${detail?.displayKey ?? params.issueKey} · ${params.scope}`}
      noun="labels"
      query={query}
      onQueryChange={setQuery}
      candidates={candidates.map((label) => ({
        key: label.name,
        title: label.name,
        ...(label.description ? { subtitle: label.description } : {}),
        leading: <LabelDot color={labelColor(label.color)} />,
        selected: isSelected(draft, label.name, applied.has(label.name)),
      }))}
      allowed={allowed}
      notice={
        detail && !allowed
          ? (access?.blocked ?? m(msg("Changing labels needs triage access on this tracker.")))
          : null
      }
      pending={picker.candidatesPending && picker.candidates === null}
      loadError={picker.candidates ? null : picker.candidatesError}
      onRetry={picker.retry}
      truncated={picker.candidates?.truncated === true}
      onToggle={(name) => {
        const label = candidates.find((entry) => entry.name === name);
        if (label) picker.setDraft(toggleSelection(draft, name, label, applied.has(name)));
      }}
    />
  );
}

const NO_ASSIGNEE_SEARCH = Atom.make(AsyncResult.initial<IssueCandidates, never>(false));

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
  const target = issueTarget(params);
  const queryText = useDebouncedValue(query.trim(), 250);
  const searchable = picker.candidates?.assigneeSearch === true;
  const searchAtom =
    searchable && queryText !== ""
      ? issues.candidates({ ...target, input: { ...target.input, query: queryText } })
      : null;
  const result = useAtomValue(searchAtom ?? NO_ASSIGNEE_SEARCH);
  const {
    candidates,
    error: searchError,
    pending: searchPending,
  } = issueAssigneeSearchView({
    loaded: picker.candidates?.assignees ?? [],
    searchable,
    query,
    debouncedQuery: queryText,
    search: {
      data: AsyncResult.getOrElse(result, () => null),
      error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
      isPending: result.waiting || result._tag === "Initial",
    },
  });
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
        selected: isSelected(
          draft,
          candidate.id,
          detail ? issueAssigneeHeld(detail, candidate) : false,
        ),
      }))}
      allowed={allowed}
      notice={
        detail && !allowed
          ? (access?.blocked ?? m(msg("Changing assignees needs triage access on this tracker.")))
          : null
      }
      pending={(picker.candidatesPending && picker.candidates === null) || searchPending}
      loadError={searchError ?? (picker.candidates ? null : picker.candidatesError)}
      onRetry={() => {
        if (searchError && searchAtom) appAtomRegistry.refresh(searchAtom);
        else picker.retry();
      }}
      truncated={picker.candidates?.truncated === true}
      onToggle={(id) => {
        const candidate = candidates.find((entry) => entry.id === id);
        if (candidate && detail)
          picker.setDraft(
            toggleSelection(draft, id, candidate, issueAssigneeHeld(detail, candidate)),
          );
      }}
    />
  );
}
