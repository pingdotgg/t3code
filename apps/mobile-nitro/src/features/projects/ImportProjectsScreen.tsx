import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  IMPORT_PERMISSION_MESSAGE,
  IMPORT_SCAN_LIMIT_MESSAGE,
  filterProjectImport,
  importSourceNames,
  type ProjectImportRow,
  projectImportRunAtom,
  projectImportSections,
  projectImportTitle,
  runProjectImport,
} from "@t3tools/client-runtime/project-import";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { AddProjectRoutes } from "../../routes.ts";
import { agentSessionEnvironment } from "../../state/agentSessions.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage } from "../settings/controls.tsx";
import { ProblemRow, showReason } from "../settings/ProblemRow.tsx";

const NO_ROWS = { failed: [], repositories: [], folders: [] };

const QUIET = { reportFailure: false } as const;

function startImport(
  environmentId: EnvironmentId,
  rows: ReadonlyArray<ProjectImportRow>,
  refreshScan: () => void,
) {
  void runProjectImport({
    registry: appAtomRegistry,
    environmentId,
    rows,
    readProjects: () => appAtomRegistry.get(environmentProjects.projectsAtom),
    newProjectId: () => ProjectId.make(randomUUID()),
    commands: {
      createProject: (input) =>
        runAtomCommand(appAtomRegistry, projectEnvironment.create, input, QUIET),
      importThreads: (input) =>
        runAtomCommand(appAtomRegistry, agentSessionEnvironment.importThreads, input, QUIET),
    },
    hasAccess: () => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    errorText: (error) =>
      error === null
        ? mNow(msg("The connection dropped before this finished."))
        : (errorDisplayMessage(error, mNow) ?? mNow(msg("An error occurred."))),
    refreshScan,
  });
}

/** Brings in the projects an environment's agents worked on, with their threads. */
export function ImportProjectsScreen() {
  const { environmentId } = useRoute().params as AddProjectRoutes["AddProjectImport"];
  const m = useMessages();
  const theme = useTheme();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const sources = importSourceNames(
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.providers,
  ).join(", ");
  const canImport = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const scanAtom = agentSessionEnvironment.scan({ environmentId, input: {} });
  const scan = useAtomValue(scanAtom);
  const refreshScan = useAtomRefresh(scanAtom);
  const run = useAtomValue(projectImportRunAtom(environmentId));
  const data = AsyncResult.getOrElse(scan, () => null);
  const [query, setQuery] = useState("");
  const sections =
    data === null ? NO_ROWS : projectImportSections({ environmentId, scan: data, projects, run });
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
  const { result } = run;
  const skipped = result?.skippedThreads ?? 0;
  const footer = !canImport
    ? m(IMPORT_PERMISSION_MESSAGE)
    : skipped > 0
      ? m(
          msg`${plural({ count: skipped }, { one: part`${{ count: skipped }} thread could not be imported.`, other: part`${{ count: skipped }} threads could not be imported.` })}`,
        )
      : data?.truncated === true
        ? m(IMPORT_SCAN_LIMIT_MESSAGE)
        : null;
  const title = projectImportTitle(run, picked.length, m);
  const section = (key: string, heading: string, entries: ReadonlyArray<ProjectImportRow>) =>
    entries.length === 0 ? null : (
      <GroupedSection key={key} title={heading}>
        {entries.map((row) => {
          const { candidate, folder, isNew } = row;
          const age =
            candidate.lastActiveAt === null
              ? ""
              : formatCompactRelativeTime(candidate.lastActiveAt, m);
          const threads = m(
            msg`${plural({ count: candidate.threadCount }, { one: part`${{ count: candidate.threadCount }} thread`, other: part`${{ count: candidate.threadCount }} threads` })}`,
          );
          const failed = result?.failures.has(candidate.key) === true;
          const subtitle = [folder, threads, age].filter(Boolean).join(" · ");
          const title = `${row.label}, ${subtitle}`;
          return (
            <GroupedRow
              key={candidate.key}
              icon={
                failed
                  ? "exclamationmark.triangle"
                  : candidate.git === null
                    ? "folder"
                    : "arrow.triangle.branch"
              }
              title={row.label}
              subtitle={subtitle}
              accessibilityTitle={
                row.picked ? m(msg`${{ title }} (selected)`) : m(msg`${{ title }} (not selected)`)
              }
              subtitleLines={1}
              {...(isNew ? {} : { detail: m(msg("Added")) })}
              accessory={
                <View layout={{ width: 20, alignItems: "center" }}>
                  {row.picked ? (
                    <Icon name="checkmark" size={17} color={theme.primaryText} />
                  ) : null}
                </View>
              }
              disabled={disabled}
              onPress={() => pick([row], !row.picked)}
            />
          );
        })}
      </GroupedSection>
    );
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: title }}
        search={{ placeholder: m(msg("Search projects")), onChange: setQuery }}
        confirm={{
          label: m(msg({ context: "verb, brings projects in" })`Import`),
          disabled: !canImport || picked.length === 0,
          busyLabel: run.running === null ? undefined : title,
          onPress: () => startImport(environmentId, rows, refreshScan),
        }}
      />
      <SettingsPage lazy>
        {data === null && scan._tag !== "Failure" ? (
          <View key="scanning" layout={{ gap: 12, alignItems: "center", paddingTop: 24 }}>
            <ActivityIndicator />
            <Note>{m(msg`Looking for projects in your ${{ sources }} history…`)}</Note>
          </View>
        ) : null}
        {scan._tag === "Failure" ? (
          <GroupedSection key="scan-error">
            <GroupedRow
              icon="arrow.clockwise"
              title={m(msg("Could not check projects"))}
              tint={theme.danger}
              disabled={scan.waiting}
              {...(scan.waiting ? { accessory: <ActivityIndicator /> } : {})}
              onPress={() =>
                void showReason(
                  m(msg("Could not check projects")),
                  formatQueryError(scan.cause, m),
                  refreshScan,
                )
              }
            />
          </GroupedSection>
        ) : null}
        {data !== null && rows.length === 0 ? (
          <Note key="empty">
            {data.truncated === true
              ? m(IMPORT_SCAN_LIMIT_MESSAGE)
              : m(msg`No projects found in your ${{ sources }} history.`)}
          </Note>
        ) : null}
        {rows.length === 0 ? null : (
          <GroupedSection key="summary" {...(footer === null ? {} : { footer })}>
            <GroupedRow
              key="all"
              icon="checkmark.circle"
              title={allShownPicked ? m(msg("Select none")) : m(msg("Select all"))}
              detail={m(msg`${{ selected: picked.length }} of ${{ total: rows.length }}`)}
              disabled={disabled || shownRows.length === 0}
              onPress={() => pick(shownRows, !allShownPicked)}
            />
            {result === null || result.failures.size === 0 ? null : (
              <ProblemRow
                key="failures"
                icon="exclamationmark.triangle"
                title={m(
                  msg`${plural({ count: result.failures.size }, { one: part`${{ count: result.failures.size }} project not imported`, other: part`${{ count: result.failures.size }} projects not imported` })}`,
                )}
                reason={[...new Set(result.failures.values())].join("\n\n")}
              />
            )}
          </GroupedSection>
        )}
        {rows.length > 0 && shownRows.length === 0 ? (
          <Note key="no-match">{m(msg("No projects match that search."))}</Note>
        ) : null}
        {section("failed", m(msg("Not imported")), shown.failed)}
        {section("repositories", m(msg("Repositories")), shown.repositories)}
        {section("folders", m(msg("Other folders")), shown.folders)}
      </SettingsPage>
    </View>
  );
}
