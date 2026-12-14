import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import {
  type ContextAgentImprovementFailure,
  type ContextAgentImprovementItem,
  ContextAgentImprovementReading,
  type ContextAgentImprovementReport,
  ContextAgentImprovements,
  ContextAgentImprovementScanCommand,
  ContextAgentImprovementScanState,
  type ContextAgentImprovementSource,
  type EnvironmentId,
  type ProviderInstanceId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useClientSettings } from "../../hooks/useSettings";
import { contextAgentSettingsEnvironment } from "../../state/contextAgentSettings";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { toastManager } from "../ui/toast";
import { toastCommandFailure } from "./contextAgentSettingsControls";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Translate = ReturnType<typeof useGT>;

const isRead = ContextAgentImprovements.guards.Read;
const isUnreadable = ContextAgentImprovements.guards.Unreadable;
const isRunningScan = ContextAgentImprovementScanState.guards.Running;
const isInterpreted = ContextAgentImprovementReading.guards.Interpreted;

const scanFailureText = (failure: ContextAgentImprovementFailure, gt: Translate) =>
  ({
    storage: gt`The context-agent app could not read the projects' history.`,
    report: gt`The context-agent app could not write or read the improvement documents.`,
    embedding: gt`The embedding model could not group similar corrections. Check the embedding settings under Memory search.`,
    modelUnavailable: gt`No model can read the items. Choose an improvement scan model above, check that its provider is signed in, and try again.`,
    modelUnreachable: gt`The model server did not answer, so the scan stopped. Check the connection to it and try again.`,
    internal: gt`Something went wrong while scanning. Try again.`,
    other: gt`The scan stopped short. Try again.`,
  })[failure];

/** Where the scan stands, in one sentence; nothing while idle. */
const stateText = (state: ContextAgentImprovementScanState, hasResult: boolean, gt: Translate) =>
  ContextAgentImprovementScanState.match(state, {
    Idle: () => null,
    Running: ({ repositories, items }) =>
      repositories.total === 0
        ? gt`Gathering corrections and failures from the history…`
        : gt`Scanning: ${{ repositoriesDone: repositories.done.toLocaleString() }} of ${{ repositoriesTotal: repositories.total.toLocaleString() }} repositories, ${{ itemsDone: items.done.toLocaleString() }} of ${{ itemsTotal: items.total.toLocaleString() }} items read.`,
    Failed: ({ failure }) => scanFailureText(failure, gt),
    Stopped: () =>
      hasResult ? gt`The scan was stopped. The previous result stays.` : gt`The scan was stopped.`,
  });

const sourceText = (source: ContextAgentImprovementSource, gt: Translate) =>
  ({
    correction: gt`Repeated correction`,
    toolFailure: gt`Repeated tool failure`,
    cardFailure: gt`Board card failure`,
  })[source];

/** Draft prompt that starts a `/goal` thread from one interpreted improvement item. */
function improvementGoalPrompt(reading: {
  readonly change?: string;
  readonly acceptance?: string;
}): string | null {
  const change = reading.change?.trim() ?? "";
  if (change.length === 0) return null;
  const acceptance = reading.acceptance?.trim() ?? "";
  return acceptance.length === 0 ? `/goal ${change}` : `/goal ${change}\n\nOutcome: ${acceptance}`;
}

/**
 * The improvement scan of the open projects' history and the documents it last wrote, one row per
 * repository. Read when the page opens and every two seconds while a scan runs.
 */
export function ImprovementScanRows(props: {
  readonly target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly instanceId: ProviderInstanceId };
  };
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(contextAgentSettingsEnvironment.improvements(props.target));
  const send = useAtomCommand(contextAgentSettingsEnvironment.improvementScan, {
    reportFailure: false,
  });
  const projects = useProjects();
  const openNewThread = useNewThreadHandler();
  const environmentProjects = projects.filter(
    (project) => project.environmentId === props.target.environmentId,
  );
  const startGoal = (projectRef: ScopedProjectRef, prompt: string) => {
    void Promise.resolve(openNewThread(projectRef, { prompt })).catch(() => undefined);
  };
  const [pending, setPending] = useState(false);

  const scan = async (command: ContextAgentImprovementScanCommand, failureTitle: string) => {
    setPending(true);
    const result = await send({ ...props.target, input: { ...props.target.input, command } });
    setPending(false);
    toastCommandFailure(result, failureTitle);
    query.refresh();
  };

  const improvements: ContextAgentImprovements | null = query.data;
  const read = isRead(improvements) ? improvements : null;
  const running = read !== null && isRunningScan(read.state);
  const status =
    improvements === null
      ? query.error === null
        ? gt`Reading the improvements…`
        : gt`Could not read the context-agent app's improvements.`
      : isUnreadable(improvements)
        ? improvements.failure === "other"
          ? gt`The context-agent app could not read its improvements.`
          : scanFailureText(improvements.failure, gt)
        : [
            stateText(improvements.state, improvements.scan !== null, gt),
            improvements.scan === null
              ? gt`No scan has run yet.`
              : gt`These are the results of the scan at ${{ time: formatDateTimeTimestamp(improvements.scan.generatedAt, timestampFormat) }}.`,
            improvements.scan?.reports.length === 0
              ? gt`None of the open projects is a git repository.`
              : null,
          ]
            .filter((line) => line !== null)
            .join(" ");

  return (
    <>
      <SettingsRow
        {...searchable("context-agent-improvement-scan")}
        description={
          <>
            <T>
              Finds corrections and failures repeated in the open projects over 90 days and writes
              each repository a work specification to fix them.
            </T>{" "}
            <T>It changes no repository; the model above reads each item.</T>
          </>
        }
        status={<span role="status">{status}</span>}
        control={
          running ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() =>
                void scan(
                  ContextAgentImprovementScanCommand.cases.Stop.make({}),
                  gt`Could not stop the scan`,
                )
              }
            >
              {gt({ context: "stop the improvement scan" })`Stop`}
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={pending || improvements === null}
              onClick={() =>
                void scan(
                  ContextAgentImprovementScanCommand.cases.Start.make({}),
                  gt`Could not start the scan`,
                )
              }
            >
              {read?.scan === null || read === null
                ? gt`Find improvements`
                : gt({ context: "run the improvement scan again" })`Find again`}
            </Button>
          )
        }
      />
      {read?.scan?.reports.map((report) => {
        const project = findProjectByPath(environmentProjects, report.repository);
        return (
          <ReportRow
            key={report.repository}
            report={report}
            projectRef={
              project === undefined ? null : scopeProjectRef(props.target.environmentId, project.id)
            }
            onStartGoal={startGoal}
          />
        );
      })}
    </>
  );
}

function ReportRow(props: {
  readonly report: ContextAgentImprovementReport;
  readonly projectRef: ScopedProjectRef | null;
  readonly onStartGoal: (projectRef: ScopedProjectRef, prompt: string) => void;
}) {
  const gt = useGT();
  const { report } = props;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    onError: () =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy the document`,
        description: gt`Open the work specification below and copy its text yourself.`,
      }),
  });
  const name = report.repository.split(/[/\\]/u).findLast((part) => part !== "") ?? "";
  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-2">
          {name}
          <Badge variant="secondary" size="sm">
            {gt`${plural(
              { count: report.items.length },
              {
                one: part`${{ count: report.items.length }} item`,
                other: part`${{ count: report.items.length }} items`,
              },
            )}`}
          </Badge>
        </span>
      }
      description={<span className="font-mono [overflow-wrap:anywhere]">{report.repository}</span>}
      control={
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => copyToClipboard(report.markdown, undefined)}
        >
          {isCopied ? gt`Copied` : gt`Copy document`}
        </Button>
      }
    >
      {report.items.length === 0 ? (
        <p className="pb-2 text-xs text-muted-foreground">
          <T>No correction or failure repeated, so there is nothing to fix.</T>
        </p>
      ) : (
        <ol className="flex flex-col gap-1.5 pb-2 text-xs">
          {report.items.map((item) => (
            <ItemLine
              key={item.id}
              item={item}
              projectRef={props.projectRef}
              onStartGoal={props.onStartGoal}
            />
          ))}
        </ol>
      )}
      <Collapsible className="mb-2">
        <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground">
          <ChevronRightIcon className="size-3 transition-transform group-data-panel-open:rotate-90" />
          <T>Show the work specification</T>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <p className="pt-2 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {report.file}
          </p>
          <pre className="mt-2 max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">
            {report.markdown}
          </pre>
        </CollapsiblePanel>
      </Collapsible>
    </SettingsRow>
  );
}

function ItemLine(props: {
  readonly item: ContextAgentImprovementItem;
  readonly projectRef: ScopedProjectRef | null;
  readonly onStartGoal: (projectRef: ScopedProjectRef, prompt: string) => void;
}) {
  const gt = useGT();
  const { item, projectRef, onStartGoal } = props;
  const goalPrompt = isInterpreted(item.reading) ? improvementGoalPrompt(item.reading) : null;
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex items-baseline gap-2">
        <Badge variant="outline" size="sm">
          {sourceText(item.source, gt)}
        </Badge>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.title}</span>
        <span className="shrink-0 text-muted-foreground">
          {gt`${plural(
            { count: item.count },
            {
              one: part`${{ count: item.count }} time`,
              other: part`${{ count: item.count }} times`,
            },
          )}`}
        </span>
        {projectRef !== null && goalPrompt !== null ? (
          <InlineButton onClick={() => onStartGoal(projectRef, goalPrompt)}>
            {gt({
              context: "starts a new thread with a context-agent improvement item as its Goal",
            })`Start as Goal`}
          </InlineButton>
        ) : null}
      </div>
      <span className="text-muted-foreground [overflow-wrap:anywhere]">
        {isInterpreted(item.reading)
          ? gt`Guidance: ${{ rule: item.reading.rule }}`
          : gt`The model could not read this item. Check its evidence in the document.`}
      </span>
    </li>
  );
}
