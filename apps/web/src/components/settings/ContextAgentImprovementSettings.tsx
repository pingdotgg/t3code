import type {
  ContextAgentImprovementFailure,
  ContextAgentImprovementItem,
  ContextAgentImprovementReport,
  ContextAgentImprovementScanCommand,
  ContextAgentImprovementScanState,
  ContextAgentImprovementSource,
  ContextAgentImprovements,
  EnvironmentId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { contextAgentSettingsEnvironment } from "../../state/contextAgentSettings";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { toastManager } from "../ui/toast";
import { toastCommandFailure } from "./contextAgentSettingsControls";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Translate = ReturnType<typeof useGT>;

const scanFailureText = (failure: ContextAgentImprovementFailure, gt: Translate) =>
  ({
    storage: gt("The context-agent app could not read the projects' history."),
    report: gt("The context-agent app could not write or read the improvement documents."),
    embedding: gt(
      "The embedding model could not group similar corrections. Check the embedding settings under Memory search.",
    ),
    modelUnavailable: gt(
      "No model can read the items. Choose an improvement scan model above, check that its provider is signed in, and try again.",
    ),
    modelUnreachable: gt(
      "The model server did not answer, so the scan stopped. Check the connection to it and try again.",
    ),
    internal: gt("Something went wrong while scanning. Try again."),
    other: gt("The scan stopped short. Try again."),
  })[failure];

/** Where the scan stands, in one sentence; nothing while idle. */
const stateText = (state: ContextAgentImprovementScanState, hasResult: boolean, gt: Translate) =>
  state._tag === "Running"
    ? state.repositories.total === 0
      ? gt("Gathering corrections and failures from the history…")
      : gt(
          "Scanning: {repositoriesDone} of {repositoriesTotal} repositories, {itemsDone} of {itemsTotal} items read.",
          {
            repositoriesDone: state.repositories.done.toLocaleString(),
            repositoriesTotal: state.repositories.total.toLocaleString(),
            itemsDone: state.items.done.toLocaleString(),
            itemsTotal: state.items.total.toLocaleString(),
          },
        )
    : state._tag === "Failed"
      ? scanFailureText(state.failure, gt)
      : state._tag === "Stopped"
        ? hasResult
          ? gt("The scan was stopped. The previous result stays.")
          : gt("The scan was stopped.")
        : null;

const sourceText = (source: ContextAgentImprovementSource, gt: Translate) =>
  ({
    correction: gt("Repeated correction"),
    toolFailure: gt("Repeated tool failure"),
    cardFailure: gt("Board card failure"),
  })[source];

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
  const [pending, setPending] = useState(false);

  const scan = async (command: ContextAgentImprovementScanCommand, failureTitle: string) => {
    setPending(true);
    const result = await send({ ...props.target, input: { ...props.target.input, command } });
    setPending(false);
    toastCommandFailure(result, failureTitle);
    query.refresh();
  };

  const improvements: ContextAgentImprovements | null = query.data;
  const read = improvements?._tag === "Read" ? improvements : null;
  const running = read?.state._tag === "Running";
  const status =
    improvements === null
      ? query.error === null
        ? gt("Reading the improvements…")
        : gt("Could not read the context-agent app's improvements.")
      : improvements._tag === "Unreadable"
        ? improvements.failure === "other"
          ? gt("The context-agent app could not read its improvements.")
          : scanFailureText(improvements.failure, gt)
        : [
            stateText(improvements.state, improvements.scan !== null, gt),
            improvements.scan === null
              ? gt("No scan has run yet.")
              : gt("These are the results of the scan at {time}.", {
                  time: formatDateTimeTimestamp(improvements.scan.generatedAt, timestampFormat),
                }),
            improvements.scan?.reports.length === 0
              ? gt("None of the open projects is a git repository.")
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
              onClick={() => void scan({ _tag: "Stop" }, gt("Could not stop the scan"))}
            >
              {gt("Stop", { $context: "stop the improvement scan" })}
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={pending || improvements === null}
              onClick={() => void scan({ _tag: "Start" }, gt("Could not start the scan"))}
            >
              {read?.scan === null || read === null
                ? gt("Find improvements")
                : gt("Find again", { $context: "run the improvement scan again" })}
            </Button>
          )
        }
      />
      {read?.scan?.reports.map((report) => (
        <ReportRow key={report.repository} report={report} />
      ))}
    </>
  );
}

function ReportRow(props: { readonly report: ContextAgentImprovementReport }) {
  const gt = useGT();
  const { report } = props;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    onError: () =>
      toastManager.add({
        type: "error",
        title: gt("Could not copy the document"),
        description: gt("Open the work specification below and copy its text yourself."),
      }),
  });
  const name = report.repository.split(/[/\\]/u).findLast((part) => part !== "") ?? "";
  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-2">
          {name}
          <Badge variant="secondary" size="sm">
            {gt("{count, plural, one {{count} item} other {{count} items}}", {
              count: report.items.length,
            })}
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
          {isCopied ? gt("Copied") : gt("Copy document")}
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
            <ItemLine key={item.id} item={item} />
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

function ItemLine(props: { readonly item: ContextAgentImprovementItem }) {
  const gt = useGT();
  const { item } = props;
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex items-baseline gap-2">
        <Badge variant="outline" size="sm">
          {sourceText(item.source, gt)}
        </Badge>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.title}</span>
        <span className="shrink-0 text-muted-foreground">
          {gt("{count, plural, one {{count} time} other {{count} times}}", { count: item.count })}
        </span>
      </div>
      <span className="text-muted-foreground [overflow-wrap:anywhere]">
        {item.reading._tag === "Interpreted"
          ? gt("Guidance: {rule}", { rule: item.reading.rule })
          : gt("The model could not read this item. Check its evidence in the document.")}
      </span>
    </li>
  );
}
