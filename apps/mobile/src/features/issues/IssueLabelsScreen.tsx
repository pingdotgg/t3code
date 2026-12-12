import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useAtom } from "@effect/atom-react";
import {
  issueLabelsAfterPicks,
  issueLabelSearchView,
  issuePicksAfterFailedWrite,
  issuePicksFor,
  issueWriteAfterPicks,
  noIssuePicks,
  retainedIssueLabels,
} from "@t3tools/client-runtime/issue-selection";
import { isSelected, toggleSelection } from "@t3tools/client-runtime/pull-request-selection";
import type { IssueLabelCandidate } from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useEffect, useState } from "react";

import { m } from "../../i18n/messages";
import * as Dialog from "../../components/ui/Dialog";
import { issueEnvironment, refreshIssueLists } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestLabelDot } from "../pull-requests/PullRequestLabelDot";
import { pullRequestLabelColor } from "../pull-requests/pullRequestList";
import { IssueCandidatesSheet } from "./IssueCandidatesSheet";
import { issueParamsKey, issueTarget, type IssueParams } from "./issueParams";
import { issueLabelPicksFamily } from "./issuePicks";
import { issueCommandError, useIssueAccess } from "./issuePresentation";

export function IssueLabelsScreen({ route }: StaticScreenProps<IssueParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const target = issueTarget(route.params);
  const detail = useEnvironmentQuery(issueEnvironment.detail(target)).data;
  const access = useIssueAccess(route.params, detail);
  const result = useEnvironmentQuery(issueEnvironment.candidates(target));
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const hostQuery = result.data?.labelSearch === true && debouncedQuery ? debouncedQuery : null;
  const search = useEnvironmentQuery(
    hostQuery === null
      ? null
      : issueEnvironment.candidates({
          ...target,
          input: { ...target.input, labelQuery: hostQuery },
        }),
  );
  // The atom carries a closed sheet's picks to the next one; this sheet's own live here.
  const [stored, setStored] = useAtom(issueLabelPicksFamily(issueParamsKey(route.params)));
  // Picks against an older read are dropped once, when the sheet opens.
  const [picks, setPicks] = useState(() =>
    detail ? issuePicksFor(stored, detail, false) : noIssuePicks<IssueLabelCandidate>(),
  );
  const own = detail ? issuePicksFor(picks, detail, true) : noIssuePicks<IssueLabelCandidate>();
  // What was last sent is read from the atom, so a write that fails while this sheet is open is
  // sent again when it closes.
  const current = { ...own, written: stored.basis === detail ? stored.written : null };
  const draft = current.draft;
  const allowed = access?.labels === true;
  const applied = new Set(detail?.labels.map((label) => label.name));
  const view = issueLabelSearchView({
    data: result.data,
    retained: retainedIssueLabels(detail, draft),
    query,
    debouncedQuery,
    search,
  });
  const candidates = view.candidates;
  const error = view.error ?? result.error;
  const blocked =
    detail && !allowed
      ? (access?.blocked ?? gt`Changing labels needs triage access on this tracker.`)
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- picks are sent when the sheet leaves the navigation stack, however it is dismissed
  useEffect(
    () =>
      navigation.addListener("beforeRemove", () => {
        if (!detail) return;
        const labels = issueWriteAfterPicks(
          issueLabelsAfterPicks(detail, draft),
          detail.labels.map((label) => label.name),
          current.written,
        );
        if (labels === null) return;
        const sent = { ...current, written: labels };
        setStored(sent);
        void update({ ...target, input: { ...target.input, labels } }).then((response) => {
          const failure = issueCommandError(response);
          if (failure === null) return refreshIssueLists(target.environmentId);
          // Picks made after this write was sent are kept.
          setStored((latest) => issuePicksAfterFailedWrite(latest, sent));
          Dialog.alert(m(msg("Couldn't change labels")), failure);
        });
      }),
    [navigation, detail, draft, current, setStored, update, target],
  );
  return (
    <IssueCandidatesSheet
      title={gt`Labels`}
      noun="labels"
      query={query}
      onQueryChange={setQuery}
      candidates={candidates.map((label) => ({
        key: label.name,
        title: label.name,
        ...(label.description ? { subtitle: label.description } : {}),
        leading: <PullRequestLabelDot color={pullRequestLabelColor(label.color)} />,
        // Sent when the sheet closes; a failure puts the tracker's answer back.
        selected: isSelected(draft, label.name, applied.has(label.name)),
      }))}
      allowed={allowed}
      notice={candidates.length > 0 && error ? error : blocked}
      pending={(result.isPending && !result.data) || view.pending}
      loadError={error}
      onRetry={view.error ? search.refresh : result.refresh}
      truncated={view.truncated}
      onToggle={(name) => {
        const label = candidates.find((entry) => entry.name === name);
        if (label) {
          setPicks({ ...current, draft: toggleSelection(draft, name, label, applied.has(name)) });
        }
      }}
    />
  );
}
