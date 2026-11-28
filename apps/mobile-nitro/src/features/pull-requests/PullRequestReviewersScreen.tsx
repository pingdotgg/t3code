import { useAtomValue } from "@effect/atom-react";
import {
  hostReviewerQuery,
  reviewerCandidateView,
  type ReviewerTruncation,
} from "@t3tools/client-runtime/pull-request-reviewers";
import {
  changeBatches,
  emptySelection,
  isSelected,
  selectionChanges,
  toggleSelection,
} from "@t3tools/client-runtime/pull-request-selection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestReviewerCandidate,
  PullRequestReviewerCandidateList,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { Text, TextInput, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { SelectionRow } from "./PullRequestLabelsScreen.tsx";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { Avatar, CardGroup, ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

const TRUNCATED_LABELS: Record<ReviewerTruncation, (error: string | null) => string> = {
  unsearchable: () =>
    "The provider has more reviewers than it returned. Find additional reviewers on the provider.",
  searchable: () => "The provider has more reviewers than are listed here. Search to find them.",
  "search-failed": (error) =>
    `Only listed reviewers are matched: the provider search failed. ${error ?? ""}`,
  "search-truncated": () =>
    "More reviewers match than the provider returned. Keep typing to narrow it down.",
};

const NO_CANDIDATES = Atom.make(
  AsyncResult.initial<PullRequestReviewerCandidateList, never>(false),
);

/** apps/mobile's PullRequestReviewersScreen: picks are sent when the screen closes. */
export function PullRequestReviewersScreen() {
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["PullRequestReviewers"];
  const target = pullRequestTarget(params);
  const pr = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(target)), () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const allowed = permissions.canRequestReviewers;
  const listCandidates = pr?.capabilities.reviewers.listCandidates === true;
  const result = useAtomValue(
    listCandidates ? pullRequests.reviewerCandidates(target) : NO_CANDIDATES,
  );
  const loaded = AsyncResult.getOrElse(result, () => null);
  const [query, setQuery] = useState("");
  // The bar's search field debounces, so its text is already the settled query.
  const searchInput = {
    loaded,
    searchable: pr?.capabilities.reviewers.searchCandidates === true,
    query,
    debouncedQuery: query.trim(),
  };
  const hostQuery = hostReviewerQuery(searchInput);
  const searchResult = useAtomValue(
    hostQuery === null
      ? NO_CANDIDATES
      : pullRequests.reviewerSearch({ ...target, input: { ...target.input, query: hostQuery } }),
  );
  const searched = AsyncResult.getOrElse(searchResult, () => null);
  const view = reviewerCandidateView({
    ...searchInput,
    search: {
      data: searched,
      isPending: searchResult.waiting || searchResult._tag === "Initial",
      error: searchResult._tag === "Failure" ? formatQueryError(searchResult.cause) : null,
    },
  });
  const candidates = [...view.candidates].sort(
    (a, b) => Number(b.isRequested) - Number(a.isRequested) || a.login.localeCompare(b.login),
  );
  const loadError =
    result._tag === "Failure" && loaded === null ? formatQueryError(result.cause) : null;
  const queryError = loadError ?? view.searchError;
  const [draft, setDraft] = useState(emptySelection<PullRequestReviewerCandidate>);

  const latest = useRef({ draft, known: [] as ReadonlyArray<PullRequestReviewerCandidate> });
  useLayoutEffect(() => {
    latest.current = {
      draft,
      known: [...(loaded?.candidates ?? []), ...(searched?.candidates ?? [])],
    };
  });
  // Picks are sent when the screen leaves the stack, however it is dismissed.
  useEffect(
    () => () => {
      const { draft: picks, known } = latest.current;
      const { add, remove } = selectionChanges(
        picks,
        (key, person) =>
          known.find((entry) => `${entry.kind}:${entry.id}` === key)?.isRequested ??
          person.isRequested,
      );
      const send = async (
        people: ReadonlyArray<PullRequestReviewerCandidate>,
        requested: boolean,
      ) => {
        for (const batch of changeBatches(people)) {
          const response = await runAtomCommand(
            appAtomRegistry,
            pullRequests.requestReviewers,
            {
              ...target,
              input: {
                ...target.input,
                reviewers: batch.map(({ id, kind }) => ({ id, kind })),
                requested,
              },
            },
            { reportFailure: false },
          );
          const failure = commandError(response);
          if (failure === null) continue;
          const logins = batch.map((person) => person.login).join(", ");
          showAlert(
            requested
              ? `Couldn't request a review from ${logins}`
              : `Couldn't remove the review request from ${logins}`,
            failure,
          );
        }
      };
      if (add.length + remove.length === 0) return;
      // Removing first lets a host that keeps one reviewer take the new one.
      void send(remove, false)
        .then(() => send(add, true))
        .then(() => appAtomRegistry.refresh(pullRequests.detail(target)));
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs once, on leaving
    [],
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: "Request review", subtitle: `#${params.number} · ${params.repository}` }}
        {...(listCandidates
          ? { search: { placeholder: "Search reviewers", debounceMs: 250, onChange: setQuery } }
          : {})}
      />
      {pr !== null && !listCandidates ? (
        <ReviewerById params={params} allowed={allowed} />
      ) : (
        <ScrollPage gap={12} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
          <Text key="hint" fontSize={12} color={theme.secondary} numberOfLines={0}>
            Tap someone to request a review. Tap a requested reviewer to remove the request. Changes
            are sent when you close this screen.
          </Text>
          {allowed || pr === null ? null : (
            <Text key="reason" fontSize={12} color={theme.secondary} numberOfLines={0}>
              Requesting reviews requires write access and an open pull request.
            </Text>
          )}
          {candidates.length > 0 ? (
            <CardGroup key="people">
              {candidates.map((person) => {
                const id = `${person.kind}:${person.id}`;
                const requested = isSelected(draft, id, person.isRequested);
                return (
                  <SelectionRow
                    key={id}
                    title={person.name || person.login}
                    subtitle={`${person.login}${person.kind === "team" ? " · Team" : ""}`}
                    selected={requested}
                    disabled={!allowed}
                    leading={<Avatar actor={person} size={32} />}
                    trailing={
                      requested ? (
                        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text fontSize={12} color={theme.secondary}>
                            Requested
                          </Text>
                          <Icon name="checkmark" size={14} color={theme.foreground} />
                        </View>
                      ) : (
                        <Icon name="plus" size={16} color={theme.iconMuted} />
                      )
                    }
                    onPress={() =>
                      setDraft((current) =>
                        toggleSelection(current, id, person, person.isRequested),
                      )
                    }
                  />
                );
              })}
            </CardGroup>
          ) : (loaded === null && queryError === null) || view.searchPending ? (
            <ListMessage key="loading" icon="ellipsis" title="Loading reviewers" />
          ) : (
            <View key="empty">
              <ListMessage
                icon="person.2"
                title={
                  queryError
                    ? "Couldn't load reviewers"
                    : query.trim()
                      ? "No matching reviewers"
                      : "No reviewers available"
                }
                detail={queryError ?? "Search people and teams with access to this repository."}
              />
              {queryError ? (
                <TextButton
                  label="Retry"
                  onPress={() =>
                    appAtomRegistry.refresh(
                      loadError !== null || hostQuery === null
                        ? pullRequests.reviewerCandidates(target)
                        : pullRequests.reviewerSearch({
                            ...target,
                            input: { ...target.input, query: hostQuery },
                          }),
                    )
                  }
                />
              ) : null}
            </View>
          )}
          {view.truncation ? (
            <Text key="truncated" fontSize={12} color={theme.secondary} numberOfLines={0}>
              {TRUNCATED_LABELS[view.truncation](view.searchError)}
            </Text>
          ) : null}
        </ScrollPage>
      )}
    </View>
  );
}

/** Hosts that cannot list candidates take one typed id at a time. */
function ReviewerById(props: {
  readonly params: DetailRoutes["PullRequestReviewers"];
  readonly allowed: boolean;
}) {
  const theme = useTheme();
  const target = pullRequestTarget(props.params);
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = (requested: boolean) => {
    const reviewer = id.trim();
    if (!props.allowed || reviewer === "" || busy) return;
    setBusy(true);
    setError(null);
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.requestReviewers,
      {
        ...target,
        input: { ...target.input, reviewers: [{ id: reviewer, kind: "user" }], requested },
      },
      { reportFailure: false },
    ).then((response) => {
      setBusy(false);
      const failure = commandError(response);
      setError(failure);
      if (failure === null) appAtomRegistry.refresh(pullRequests.detail(target));
    });
  };
  const enabled = props.allowed && id.trim() !== "" && !busy;
  return (
    <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
      <Text key="hint" fontSize={14} color={theme.secondary} numberOfLines={0}>
        This provider accepts a reviewer ID but cannot list candidates.
      </Text>
      <View
        key="field"
        style={{ background: theme.groupedCard, cornerRadius: 12 }}
        layout={{ paddingLeft: 12, paddingRight: 12 }}
      >
        <TextInput
          defaultValue=""
          placeholder="Reviewer login or ID"
          onTextChanged={(change) => setId(change.text)}
          layout={{ height: 48 }}
        />
      </View>
      <PrimaryButton
        key="request"
        label="Request review"
        enabled={enabled}
        onPress={() => update(true)}
      />
      <TextButton
        key="remove"
        label="Remove review request"
        {...(enabled ? {} : { color: theme.tertiary })}
        onPress={() => update(false)}
      />
      <ErrorText key="error" message={error} />
    </ScrollPage>
  );
}
