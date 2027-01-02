import { useAtomValue } from "@effect/atom-react";
import {
  changeBatches,
  emptySelection,
  hostLabelQuery,
  isSelected,
  labelSearchView,
  selectionChanges,
  toggleSelection,
} from "@t3tools/client-runtime/pull-request-selection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestLabelCandidate,
  PullRequestLabelCandidateList,
} from "@t3tools/contracts/pullRequest";
import { withTextDirectionMark } from "@t3tools/shared/textDirection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { labelColor, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { CardGroup } from "./PullRequestUI.tsx";

/** A checkbox row with a leading accessory, like apps/mobile's SelectionRow. */
export function SelectionRow(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      {props.leading}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.title}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.trailing ?? (
        <Icon
          name={props.selected ? "checkmark.circle.fill" : "circle"}
          size={20}
          color={
            !props.selected
              ? theme.iconMuted
              : Platform.OS === "android"
                ? theme.variables["--color-focus"]
                : theme.icon
          }
        />
      )}
    </View>
  );
  return props.disabled ? content : <Pressable onPress={props.onPress}>{content}</Pressable>;
}

const NO_SEARCH = Atom.make(AsyncResult.initial<PullRequestLabelCandidateList, never>(false));

/** apps/mobile's PullRequestLabelsScreen: picks are sent when the screen closes. */
export function PullRequestLabelsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["PullRequestLabels"];
  const target = pullRequestTarget(params);
  const pr = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(target)), () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const allowed = permissions.canEditLabels;
  const readOnlyReason =
    pr === null || allowed
      ? null
      : !permissions.connected
        ? m(msg("Reconnect to change labels."))
        : !permissions.canSetLabels
          ? m(msg("This device isn't allowed to change source control on this environment."))
          : pr.capabilities.labels !== true
            ? m(msg("This provider doesn't support changing labels."))
            : m(msg("Changing labels needs triage access on this repository."));
  const result = useAtomValue(pullRequests.labelCandidates(target));
  const data = AsyncResult.getOrElse(result, () => null);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState(emptySelection<PullRequestLabelCandidate>);
  const searching = query.trim().length > 0;
  const hostQuery = hostLabelQuery(data?.searchable, query.trim());
  const searchAtom =
    hostQuery === null
      ? NO_SEARCH
      : pullRequests.labelSearch({ ...target, input: { ...target.input, query: hostQuery } });
  const searchResult = useAtomValue(searchAtom);
  const view = labelSearchView({
    loaded: data?.candidates,
    searchable: data?.searchable,
    query,
    // The bar's search field waits for a pause, so its text is already the settled query.
    debouncedQuery: query.trim(),
    searched: AsyncResult.getOrElse(searchResult, () => null)?.candidates,
    search: {
      isPending: searchResult.waiting || searchResult._tag === "Initial",
      error: searchResult._tag === "Failure" ? formatQueryError(searchResult.cause) : null,
    },
  });
  // Host order, not applied-first: re-sorting on toggle would move the row out from under a tap.
  const { candidates } = view;

  const latest = useRef({ draft, candidates: data?.candidates });
  useLayoutEffect(() => {
    latest.current = { draft, candidates: data?.candidates };
  });
  // Picks are sent when the screen leaves the stack, however it is dismissed.
  useEffect(
    () => () => {
      const { draft: picks, candidates: current } = latest.current;
      const { add, remove } = selectionChanges(
        picks,
        (name, label) =>
          current?.find((entry) => entry.name === name)?.isApplied ?? label.isApplied,
      );
      const send = async (labels: ReadonlyArray<PullRequestLabelCandidate>, applied: boolean) => {
        for (const batch of changeBatches(labels)) {
          const names = batch.map((label) => label.name);
          const response = await runAtomCommand(
            appAtomRegistry,
            pullRequests.setLabels,
            { ...target, input: { ...target.input, labels: names, applied } },
            { reportFailure: false },
          );
          const failure = commandError(response);
          if (failure !== null)
            showAlert(
              applied
                ? mNow(msg`Couldn't add ${{ labels: names.join(", ") }}`)
                : mNow(msg`Couldn't remove ${{ labels: names.join(", ") }}`),
              failure,
            );
        }
      };
      // Adding first keeps the Labels row from showing empty between the two writes.
      void send(add, true).then(() => send(remove, false));
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs once, on leaving
    [],
  );

  const loadError =
    result._tag === "Failure" && data === null ? formatQueryError(result.cause) : view.error;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg({ context: "pull request labels sheet title" })`Labels`),
          subtitle: `#${params.number} · ${params.repository}`,
        }}
        search={{
          placeholder: m(msg("Search labels")),
          onChange: setQuery,
          ...(data?.searchable ? { debounceMs: 250 } : {}),
        }}
      />
      <ScrollPage gap={12} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {readOnlyReason === null ? null : (
          <Text key="reason" fontSize={12} color={theme.secondary} numberOfLines={0}>
            {readOnlyReason}
          </Text>
        )}
        {candidates.length > 0 ? (
          <CardGroup key="labels">
            {candidates.map((label) => {
              const color = labelColor(label.color);
              return (
                <SelectionRow
                  key={label.name}
                  title={label.name}
                  {...(label.description
                    ? { subtitle: withTextDirectionMark(label.description) }
                    : {})}
                  selected={isSelected(draft, label.name, label.isApplied)}
                  disabled={!allowed}
                  leading={
                    <View
                      layout={{ width: 12, height: 12 }}
                      style={{ background: color ?? theme.iconMuted, cornerRadius: 6 }}
                    />
                  }
                  onPress={() =>
                    setDraft((current) =>
                      toggleSelection(current, label.name, label, label.isApplied),
                    )
                  }
                />
              );
            })}
          </CardGroup>
        ) : (data === null || view.pending) && loadError === null ? (
          <ListMessage key="loading" icon="ellipsis" title={m(msg("Loading labels"))} />
        ) : (
          <View key="empty">
            <ListMessage
              icon="tag"
              title={
                loadError
                  ? m(msg("Couldn't load labels"))
                  : searching
                    ? m(msg("No matching labels"))
                    : m(msg("This repository has no labels"))
              }
              detail={
                loadError ??
                (searching
                  ? m(msg("Try another name."))
                  : m(msg("Create labels on the provider to use them here.")))
              }
            />
            {loadError ? (
              <TextButton
                label={m(msg("Retry"))}
                onPress={() =>
                  appAtomRegistry.refresh(
                    data === null ? pullRequests.labelCandidates(target) : searchAtom,
                  )
                }
              />
            ) : null}
          </View>
        )}
        {data?.truncated ? (
          <Text key="truncated" fontSize={12} color={theme.secondary} numberOfLines={0}>
            {data.searchable
              ? m(msg("More labels exist than are listed here."))
              : m(
                  msg(
                    "This repository has more labels than are listed here. Apply the rest on the provider.",
                  ),
                )}
          </Text>
        ) : null}
      </ScrollPage>
    </View>
  );
}
