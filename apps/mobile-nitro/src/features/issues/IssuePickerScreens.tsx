import {
  issueAssigneeHeld,
  issueAssigneesAfterPicks,
  issueLabelsAfterPicks,
} from "@t3tools/client-runtime/issue-selection";
import { isSelected, toggleSelection } from "@t3tools/client-runtime/pull-request-selection";
import { foldSearchText } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Icon } from "../../ui/Icon.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { labelColor } from "../forge/ForgeUI.tsx";
import { issueAssigneePicksFamily, issueLabelPicksFamily, issueParamsKey } from "./issueAccess.ts";
import { IssueCandidatesScreen } from "./IssueCandidatesScreen.tsx";
import { useIssueLabelSearch } from "./useIssueLabelSearch.ts";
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
  const loaded = new Map(picker.candidates?.labels.map((label) => [label.name, label]));
  for (const label of detail?.labels ?? []) {
    if (!loaded.has(label.name)) loaded.set(label.name, { ...label, description: null });
  }
  for (const { item } of draft.values()) {
    if (!loaded.has(item.name)) loaded.set(item.name, item);
  }
  const search = useIssueLabelSearch({
    query,
    labels: [...loaded.values()],
    scopes: picker.candidates?.labelSearch === true ? [picker.target] : [],
    localOnlyLabelsTruncated:
      picker.candidates?.labelSearch === undefined && picker.candidates?.truncated === true,
  });
  const { candidates } = search;
  const error = search.error ?? picker.candidatesError;
  const blocked =
    detail && !allowed
      ? (access?.blocked ?? m(msg("Changing labels needs triage access on this tracker.")))
      : null;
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
      notice={blocked ?? (candidates.length > 0 ? error : null)}
      pending={(picker.candidatesPending && picker.candidates === null) || search.pending}
      loadError={error}
      onRetry={search.error ? search.retry : picker.retry}
      truncated={search.truncated}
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
  const needle = foldSearchText(query.trim());
  const candidates = (picker.candidates?.assignees ?? []).filter((candidate) =>
    foldSearchText(`${candidate.login} ${candidate.name ?? ""}`).includes(needle),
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
      pending={picker.candidatesPending && picker.candidates === null}
      loadError={picker.candidates ? null : picker.candidatesError}
      onRetry={picker.retry}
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
