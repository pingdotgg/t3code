import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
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
  const { repositories, folders } =
    scan.data === null
      ? { repositories: [], folders: [] }
      : projectImportRows({ environmentId, scan: scan.data, projects, picked: run.picked });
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
  const start = () =>
    void runProjectImport({
      registry: appAtomRegistry,
      environmentId,
      selection: picked.map((row) => row.candidate),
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
  const done =
    result === null
      ? null
      : [
          gt`${plural(
            { count: result.threads },
            {
              one: part`Imported ${{ count: result.threads }} thread.`,
              other: part`Imported ${{ count: result.threads }} threads.`,
            },
          )}`,
          ...(result.skippedThreads === 0
            ? []
            : [
                gt`${plural(
                  { count: result.skippedThreads },
                  {
                    one: part`${{ count: result.skippedThreads }} thread could not be imported.`,
                    other: part`${{ count: result.skippedThreads }} threads could not be imported.`,
                  },
                )}`,
              ]),
        ].join(" ");
  const section = (title: string, entries: ReadonlyArray<ProjectImportRow>) =>
    entries.length === 0 ? null : (
      <SettingsSection title={title}>
        {entries.map((row) => (
          <CandidateRow
            key={row.candidate.key}
            row={row}
            failure={result?.failures.get(row.candidate.key) ?? null}
            disabled={disabled}
            onPress={() => toggle(row)}
          />
        ))}
      </SettingsSection>
    );
  return (
    <SettingsScreen
      title={gt`Import projects`}
      confirm={{
        label: gt({ context: "verb, brings projects in" })`Import`,
        disabled: !canImport || picked.length === 0,
        loading: run.running !== null,
        onPress: start,
      }}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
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
              onPress={() =>
                showReason(gt`Could not check projects`, scan.error ?? "", scan.refresh)
              }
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
          <SettingsSection
            footer={
              canImport
                ? (done ??
                  (scan.data?.truncated
                    ? m(IMPORT_SCAN_LIMIT_MESSAGE)
                    : gt`Each project you pick is added with its threads. Files on disk are not touched.`))
                : m(IMPORT_PERMISSION_MESSAGE)
            }
          >
            <ListActionRow
              icon="checkmark.circle"
              label={
                run.running !== null
                  ? gt`Importing…`
                  : picked.length === rows.length
                    ? gt`Select none`
                    : gt`Select all`
              }
              detail={
                run.running === null
                  ? gt`${{ selected: picked.length }} of ${{ total: rows.length }}`
                  : gt`${{ selected: run.running.done + 1 }} of ${{ total: run.running.total }}`
              }
              disabled={!canImport}
              loading={run.running !== null}
              onPress={() =>
                pick(
                  picked.length === rows.length ? [] : rows.map(({ candidate }) => candidate.key),
                )
              }
            />
            {result === null || result.failures.size === 0 ? null : (
              <ProblemRow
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
        {section(gt`Repositories`, repositories)}
        {section(gt`Other folders`, folders)}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function CandidateRow(props: {
  readonly row: ProjectImportRow;
  readonly failure: string | null;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { candidate, isNew, label, picked } = props.row;
  const age =
    candidate.lastActiveAt === null ? "" : formatCompactRelativeTime(candidate.lastActiveAt, m);
  const threads = gt`${plural(
    { count: candidate.threadCount },
    {
      one: part`${{ count: candidate.threadCount }} thread`,
      other: part`${{ count: candidate.threadCount }} threads`,
    },
  )}`;
  const description = age === "" ? threads : `${threads} · ${age}`;
  return (
    <RowPressable
      accessibilityRole="checkbox"
      accessibilityLabel={[label, description].join(", ")}
      accessibilityState={{ checked: picked, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className="bg-grouped-card"
    >
      <ListRowLayout
        icon={candidate.git === null ? "folder" : "arrow.triangle.branch"}
        label={label}
        description={description}
        problem={props.failure === null ? undefined : gt`Not imported`}
        detail={isNew ? undefined : gt`Already added`}
        oneLine
        accessory={
          <View className="size-6 items-center justify-center">
            {picked ? (
              <SymbolView
                name="checkmark"
                size={18}
                tintColorClassName="accent-primary-text"
                type="monochrome"
                weight="semibold"
              />
            ) : null}
          </View>
        }
      />
    </RowPressable>
  );
}
