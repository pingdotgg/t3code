import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  filterProjectImport,
  IMPORT_PERMISSION_MESSAGE,
  IMPORT_SCAN_LIMIT_MESSAGE,
  importSourceNames,
  type ProjectImportRow,
  projectImportRunAtom,
  projectImportSections,
  projectImportTitle,
  runProjectImport,
} from "@t3tools/client-runtime/project-import";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { uuidv4 } from "../../lib/uuid";
import { agentSessionEnvironment } from "../../state/agentSessions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useServerConfigs } from "../../state/entities";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProblemRow, useReasonAlert } from "../settings/components/ProblemRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";

const NO_ROWS = { failed: [], repositories: [], folders: [] };

type ListItem =
  | { readonly kind: "title"; readonly key: string; readonly title: string }
  | {
      readonly kind: "row";
      readonly key: string;
      readonly row: ProjectImportRow;
      readonly first: boolean;
      readonly last: boolean;
    };

const sectionItems = (title: string, rows: ReadonlyArray<ProjectImportRow>): ListItem[] =>
  rows.length === 0
    ? []
    : [
        { kind: "title", key: `title:${title}`, title },
        ...rows.map((row, index) => ({
          kind: "row" as const,
          key: row.candidate.key,
          row,
          first: index === 0,
          last: index === rows.length - 1,
        })),
      ];

/** Brings in the projects an environment's agents worked on, with their threads. */
export function AddProjectImportRoute({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const showReason = useReasonAlert();
  const projects = useProjects();
  const sources = importSourceNames(useServerConfigs().get(environmentId)?.providers).join(", ");
  const canImport = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const scan = useEnvironmentQuery(agentSessionEnvironment.scan({ environmentId, input: {} }));
  const run = useAtomValue(projectImportRunAtom(environmentId));
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const importThreads = useAtomCommand(agentSessionEnvironment.importThreads, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search projects`,
    accessibilityLabel: gt`Search projects`,
    clearAccessibilityLabel: gt`Clear search`,
  };
  const searchInset = useSearchToolbarInset(search);
  const sections =
    scan.data === null
      ? NO_ROWS
      : projectImportSections({ environmentId, scan: scan.data, projects, run });
  const rows = [...sections.failed, ...sections.repositories, ...sections.folders];
  const shown = filterProjectImport(sections, query);
  const shownRows = [...shown.failed, ...shown.repositories, ...shown.folders];
  const picked = rows.filter((row) => row.picked);
  const allShownPicked = shownRows.length > 0 && shownRows.every((row) => row.picked);
  const disabled = !canImport || run.running !== null;
  const pick = (changed: ReadonlyArray<ProjectImportRow>, value: boolean) => {
    const keys = new Set(picked.map(({ candidate }) => candidate.key));
    for (const { candidate } of changed) {
      if (value) keys.add(candidate.key);
      else keys.delete(candidate.key);
    }
    appAtomRegistry.set(projectImportRunAtom(environmentId), {
      ...run,
      picked: keys,
      known: new Set(rows.map(({ candidate }) => candidate.key)),
      justRan: false,
    });
  };
  const start = () =>
    void runProjectImport({
      registry: appAtomRegistry,
      environmentId,
      rows,
      readProjects: () => appAtomRegistry.get(environmentProjects.projectsAtom),
      newProjectId: () => ProjectId.make(uuidv4()),
      commands: { createProject, importThreads },
      hasAccess: () => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      errorText: (error) =>
        error === null
          ? gt`The connection dropped before this finished.`
          : (errorDisplayMessage(error, m) ?? gt`An error occurred.`),
      refreshScan: scan.refresh,
    });
  const { result } = run;
  const skipped = result?.skippedThreads ?? 0;
  const footer = !canImport
    ? m(IMPORT_PERMISSION_MESSAGE)
    : skipped > 0
      ? gt`${plural(
          { count: skipped },
          {
            one: part`${{ count: skipped }} thread could not be imported.`,
            other: part`${{ count: skipped }} threads could not be imported.`,
          },
        )}`
      : scan.data?.truncated
        ? m(IMPORT_SCAN_LIMIT_MESSAGE)
        : undefined;
  const header = (
    <View className="gap-6 px-5 pt-4">
      {scan.data === null && scan.error === null ? (
        <View className="items-center gap-3 py-8">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
          <Text className="text-center text-base text-foreground-muted">
            <T>
              Looking for projects in your <Var>{sources}</Var> history…
            </T>
          </Text>
        </View>
      ) : null}
      {scan.error === null ? null : (
        <SettingsSection>
          <ListActionRow
            icon="arrow.clockwise"
            tone="danger"
            label={gt`Could not check projects`}
            oneLine
            loading={scan.isPending}
            onPress={() => showReason(gt`Could not check projects`, scan.error ?? "", scan.refresh)}
          />
        </SettingsSection>
      )}
      {scan.data !== null && rows.length === 0 ? (
        <Text className="px-2 text-base text-foreground-muted">
          {scan.data.truncated
            ? m(IMPORT_SCAN_LIMIT_MESSAGE)
            : gt`No projects found in your ${{ sources }} history.`}
        </Text>
      ) : null}
      {rows.length === 0 ? null : (
        <SettingsSection footer={footer}>
          <ListActionRow
            icon="checkmark.circle"
            label={allShownPicked ? gt`Select none` : gt`Select all`}
            detail={gt`${{ selected: picked.length }} of ${{ total: rows.length }}`}
            disabled={disabled || shownRows.length === 0}
            onPress={() => pick(shownRows, !allShownPicked)}
          />
          {result === null || result.failures.size === 0 ? null : (
            <ProblemRow
              icon="exclamationmark.triangle"
              title={gt`${plural(
                { count: result.failures.size },
                {
                  one: part`${{ count: result.failures.size }} project not imported`,
                  other: part`${{ count: result.failures.size }} projects not imported`,
                },
              )}`}
              reason={[...new Set(result.failures.values())].join("\n\n")}
            />
          )}
        </SettingsSection>
      )}
      {rows.length > 0 && shownRows.length === 0 ? (
        <Text className="px-2 text-base text-foreground-muted">
          <T>No projects match that search.</T>
        </Text>
      ) : null}
    </View>
  );
  const renderItem = ({ item }: { readonly item: ListItem }) =>
    item.kind === "title" ? (
      <Text
        textRole="footnote"
        className="px-7 pb-2 pt-6 font-t3-medium text-foreground-muted"
        accessibilityRole="header"
      >
        {item.title}
      </Text>
    ) : (
      <View
        className="mx-5 overflow-hidden border-continuous bg-grouped-card"
        style={{
          borderTopLeftRadius: item.first ? LIST_SECTION_RADIUS : 0,
          borderTopRightRadius: item.first ? LIST_SECTION_RADIUS : 0,
          borderBottomLeftRadius: item.last ? LIST_SECTION_RADIUS : 0,
          borderBottomRightRadius: item.last ? LIST_SECTION_RADIUS : 0,
        }}
      >
        <CandidateRow
          row={item.row}
          failed={result?.failures.has(item.row.candidate.key) === true}
          disabled={disabled}
          onPress={() => pick([item.row], !item.row.picked)}
        />
      </View>
    );
  return (
    <SettingsScreen
      title={projectImportTitle(run, picked.length, m)}
      search={search}
      confirm={{
        label: gt({ context: "verb, brings projects in" })`Import`,
        disabled: !canImport || picked.length === 0,
        loading: run.running !== null,
        onPress: start,
      }}
    >
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: searchInset + Math.max(insets.bottom, 18) + 18 }}
        data={[
          ...sectionItems(gt`Not imported`, shown.failed),
          ...sectionItems(gt`Repositories`, shown.repositories),
          ...sectionItems(gt`Other folders`, shown.folders),
        ]}
        // The rows show picks and progress that their items don't hold.
        extraData={disabled}
        estimatedItemSize={64}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.kind}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={header}
        renderItem={renderItem}
        showsVerticalScrollIndicator={false}
      />
    </SettingsScreen>
  );
}

function CandidateRow(props: {
  readonly row: ProjectImportRow;
  readonly failed: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { candidate, folder, isNew, label, picked } = props.row;
  const age =
    candidate.lastActiveAt === null ? "" : formatCompactRelativeTime(candidate.lastActiveAt, m);
  const threads = gt`${plural(
    { count: candidate.threadCount },
    {
      one: part`${{ count: candidate.threadCount }} thread`,
      other: part`${{ count: candidate.threadCount }} threads`,
    },
  )}`;
  return (
    <ListChoiceRow
      multiple
      icon={
        props.failed
          ? "exclamationmark.triangle"
          : candidate.git === null
            ? "folder"
            : "arrow.triangle.branch"
      }
      label={label}
      description={[folder, threads, age].filter(Boolean).join(" · ")}
      {...(isNew ? {} : { detail: gt`Added` })}
      oneLine
      selected={picked}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}
