import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  IMPORT_PERMISSION_MESSAGE,
  IMPORT_SCAN_LIMIT_MESSAGE,
  importSourceNames,
  projectImportRows,
  type ProjectImportRow,
  projectImportRunAtom,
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

const QUIET = { reportFailure: false } as const;

function startImport(
  environmentId: EnvironmentId,
  picked: ReadonlyArray<ProjectImportRow>,
  refreshScan: () => void,
) {
  void runProjectImport({
    registry: appAtomRegistry,
    environmentId,
    selection: picked.map((row) => row.candidate),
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
  const { repositories, folders } =
    data === null
      ? { repositories: [], folders: [] }
      : projectImportRows({ environmentId, scan: data, projects, picked: run.picked });
  const rows = [...repositories, ...folders];
  const picked = rows.filter((row) => row.picked);
  const disabled = !canImport || run.running !== null;
  const pick = (keys: Iterable<string>) =>
    appAtomRegistry.set(projectImportRunAtom(environmentId), {
      ...run,
      picked: new Set(keys),
    });
  const toggle = (row: ProjectImportRow) => {
    const keys = new Set(picked.map(({ candidate }) => candidate.key));
    if (!keys.delete(row.candidate.key)) keys.add(row.candidate.key);
    pick(keys);
  };
  const { result } = run;
  const done =
    result === null
      ? null
      : [
          m(
            msg`${plural({ count: result.threads }, { one: part`Imported ${{ count: result.threads }} thread.`, other: part`Imported ${{ count: result.threads }} threads.` })}`,
          ),
          ...(result.skippedThreads === 0
            ? []
            : [
                m(
                  msg`${plural({ count: result.skippedThreads }, { one: part`${{ count: result.skippedThreads }} thread could not be imported.`, other: part`${{ count: result.skippedThreads }} threads could not be imported.` })}`,
                ),
              ]),
        ].join(" ");
  const section = (key: string, title: string, entries: ReadonlyArray<ProjectImportRow>) =>
    entries.length === 0 ? null : (
      <GroupedSection key={key} title={title}>
        {entries.map((row) => {
          const { candidate } = row;
          const age =
            candidate.lastActiveAt === null
              ? ""
              : formatCompactRelativeTime(candidate.lastActiveAt, m);
          const threads = m(
            msg`${plural({ count: candidate.threadCount }, { one: part`${{ count: candidate.threadCount }} thread`, other: part`${{ count: candidate.threadCount }} threads` })}`,
          );
          const failed = result?.failures.has(candidate.key) === true;
          return (
            <GroupedRow
              key={candidate.key}
              icon={candidate.git === null ? "folder" : "arrow.triangle.branch"}
              title={row.label}
              subtitle={
                failed ? m(msg("Not imported")) : age === "" ? threads : `${threads} · ${age}`
              }
              subtitleLines={1}
              {...(failed ? { subtitleColor: theme.danger } : {})}
              {...(row.isNew ? {} : { detail: m(msg("Already added")) })}
              accessory={
                <View layout={{ width: 20, alignItems: "center" }}>
                  {row.picked ? (
                    <Icon name="checkmark" size={17} color={theme.primaryText} />
                  ) : null}
                </View>
              }
              disabled={disabled}
              onPress={() => toggle(row)}
            />
          );
        })}
      </GroupedSection>
    );
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Import projects")) }}
        confirm={{
          label: m(msg({ context: "verb, brings projects in" })`Import`),
          disabled: !canImport || picked.length === 0,
          busyLabel: run.running === null ? undefined : m(msg("Importing…")),
          onPress: () => startImport(environmentId, picked, refreshScan),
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
          <GroupedSection
            key="summary"
            footer={
              canImport
                ? (done ??
                  (data?.truncated === true
                    ? m(IMPORT_SCAN_LIMIT_MESSAGE)
                    : m(
                        msg(
                          "Each project you pick is added with its threads. Files on disk are not touched.",
                        ),
                      )))
                : m(IMPORT_PERMISSION_MESSAGE)
            }
          >
            <GroupedRow
              key="all"
              icon="checkmark.circle"
              title={
                run.running !== null
                  ? m(msg("Importing…"))
                  : picked.length === rows.length
                    ? m(msg("Select none"))
                    : m(msg("Select all"))
              }
              detail={
                run.running === null
                  ? m(msg`${{ selected: picked.length }} of ${{ total: rows.length }}`)
                  : m(msg`${{ selected: run.running.done + 1 }} of ${{ total: run.running.total }}`)
              }
              {...(run.running === null ? {} : { accessory: <ActivityIndicator /> })}
              disabled={disabled}
              onPress={() =>
                pick(
                  picked.length === rows.length ? [] : rows.map(({ candidate }) => candidate.key),
                )
              }
            />
            {result === null || result.failures.size === 0 ? null : (
              <ProblemRow
                key="failures"
                title={m(
                  msg`${plural({ count: result.failures.size }, { one: part`${{ count: result.failures.size }} project not imported`, other: part`${{ count: result.failures.size }} projects not imported` })}`,
                )}
                reason={[...new Set(result.failures.values())].join("\n\n")}
              />
            )}
          </GroupedSection>
        )}
        {section("repositories", m(msg("Repositories")), repositories)}
        {section("folders", m(msg("Other folders")), folders)}
      </SettingsPage>
    </View>
  );
}
