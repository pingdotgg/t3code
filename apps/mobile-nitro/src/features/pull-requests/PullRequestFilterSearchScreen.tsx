import { pullRequestLabelTitles } from "@t3tools/client-runtime/pull-request-selection";
import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  pullRequestFilterChoices,
  pullRequestFilterTargets,
  pullRequestLabelColors,
  toggledPullRequestLabels,
} from "@t3tools/client-runtime/pull-request-list";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "@t3tools/client-runtime/pull-request-query";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestFilterOptionsInput } from "@t3tools/contracts/pullRequest";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { pullRequestListQueryAtom } from "./pullRequestList.ts";
import { usePullRequestListControls } from "./usePullRequestListControls.ts";

const optionsFamily = Atom.family((key: string) => {
  const targets: readonly {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestFilterOptionsInput;
  }[] = JSON.parse(key);
  return Atom.make((get) => {
    const results = targets.map((target) => get(pullRequests.filterOptions(target)));
    return {
      values: results.flatMap((result) => Option.toArray(AsyncResult.value(result))),
      waiting: results.some((result) => result.waiting),
      failed: results.some(AsyncResult.isFailure),
    };
  });
});

function ChoiceRow(props: {
  readonly title: string;
  readonly selected: boolean;
  readonly dot: string | null | undefined;
  readonly multiple: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.onPress}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 52,
          paddingLeft: 18,
          paddingRight: 18,
        }}
      >
        {props.dot === undefined ? null : (
          <View
            layout={{ width: 10, height: 10 }}
            style={{ background: props.dot ?? theme.tertiary, cornerRadius: 5 }}
          />
        )}
        <Text
          fontSize={17}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.title}
        </Text>
        {props.multiple || props.selected ? (
          <Icon
            name={
              !props.multiple ? "checkmark" : props.selected ? "checkmark.circle.fill" : "circle"
            }
            size={props.multiple ? 20 : 17}
            color={
              !props.selected
                ? theme.iconMuted
                : Platform.OS === "android"
                  ? theme.variables["--color-focus"]
                  : theme.icon
            }
          />
        ) : null}
      </View>
    </Pressable>
  );
}

/** apps/mobile's PullRequestFilterSearchScreen: picks a label or author by searching the host. */
export function PullRequestFilterSearchScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestFilterSearch"];
  const { kind, environmentId, environmentIds, suggestions, labelColors } = params;
  const listControls = usePullRequestListControls();
  const controls = listControls.controlsFor(environmentId);
  const [typedQuery, setTypedQuery] = useAtom(pullRequestListQueryAtom);
  const typedFilters = parsePullRequestQuery(typedQuery).filters;
  const menuFilters = pullRequestMenuFilters(typedFilters, controls.filters);
  const [query, setQuery] = useState("");
  const sent = query.trim().slice(0, 100);
  const key = JSON.stringify(
    pullRequestFilterTargets(
      environmentIds.map((id) => ({
        environmentId: EnvironmentId.make(id),
        input: controls.projectId ? { projectId: ProjectId.make(controls.projectId) } : {},
      })),
      kind,
      sent,
    ),
  );
  const hosted = useAtomValue(optionsFamily(key));
  const selectedLabels = controls.filters.labels?.flat() ?? [];
  const author = menuFilters.author;
  const selected = kind === "labels" ? selectedLabels : author ? [author] : [];
  const rows = pullRequestFilterChoices({
    kind,
    selected,
    suggestions,
    hosted: hosted.values.flatMap((options) =>
      kind === "labels"
        ? options.labels.map((label) => label.name)
        : options.authors.map((candidate) => candidate.login),
    ),
    query,
  });
  const labelTitle = kind === "labels" ? pullRequestLabelTitles(rows) : undefined;
  const hostedColors = pullRequestLabelColors(hosted.values.flatMap((options) => options.labels));
  // A label picked from an earlier search keeps its dot once the host answers a new query without it.
  const [seenColors, setSeenColors] = useState(hostedColors);
  if (Object.entries(hostedColors).some(([name, color]) => seenColors[name] !== color)) {
    setSeenColors((previous) => ({ ...previous, ...hostedColors }));
  }
  const colors: Readonly<Record<string, string>> = { ...seenColors, ...labelColors };
  const isSelected = (value: string) =>
    selected.some((held) => held.toLowerCase() === value.toLowerCase());
  const choose = (value: string) => {
    if (kind === "authors") {
      const update = applyPullRequestFilterChange(typedQuery, controls.filters, {
        ...menuFilters,
        author: isSelected(value) ? undefined : value,
      });
      void listControls.setControls(environmentId, { ...controls, filters: update.filters });
      if (update.query !== typedQuery) setTypedQuery(update.query);
      navigation.goBack();
      return;
    }
    const labels = toggledPullRequestLabels(selectedLabels, value);
    void listControls.setControls(environmentId, {
      ...controls,
      filters: {
        ...controls.filters,
        labels: labels.length ? labels.map((label) => [label]) : undefined,
      },
    });
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        search={{
          placeholder: kind === "labels" ? m(msg("Search labels")) : m(msg("Search authors")),
          debounceMs: 250,
          onChange: setQuery,
        }}
      />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {rows.length > 0 ? (
          <GroupedSection key="rows">
            {rows.map((row) => (
              <ChoiceRow
                key={row.toLowerCase()}
                title={labelTitle?.(row) ?? row}
                selected={isSelected(row)}
                multiple={kind === "labels"}
                dot={kind === "labels" ? (colors[row.toLowerCase()] ?? null) : undefined}
                onPress={() => choose(row)}
              />
            ))}
          </GroupedSection>
        ) : hosted.waiting ? (
          <ListMessage key="waiting" icon="magnifyingglass" title={m(msg("Searching…"))} />
        ) : (
          <ListMessage
            key="empty"
            icon="magnifyingglass"
            title={
              hosted.failed
                ? m(msg("Couldn't search the host"))
                : kind === "labels"
                  ? m(msg("No matching labels"))
                  : m(msg("No matching authors"))
            }
            detail={
              hosted.failed
                ? m(msg("The host didn't answer. Try again in a moment."))
                : kind === "labels"
                  ? m(msg("Search the labels of the repositories this list covers."))
                  : m(msg("Search people by name or handle on the repositories' hosts."))
            }
          />
        )}
      </ScrollPage>
    </View>
  );
}
