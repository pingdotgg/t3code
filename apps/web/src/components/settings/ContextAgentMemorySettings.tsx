import type {
  ContextAgentAppSettings,
  ContextAgentEmbeddingMode,
  ContextAgentEmbeddingSettings,
  ContextAgentImportActivity,
  ContextAgentImportFailureReason,
  ContextAgentImportSettings,
  ContextAgentImportSource,
  ContextAgentImportWatch,
  ContextAgentMemoryRepair,
  ContextAgentModelDownload,
  ContextAgentModelPurpose,
  ContextAgentRecallProject,
  ContextAgentUnplacedReason,
  ContextAgentWebGpuFailure,
  EnvironmentId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { type Controls, wholeNumber } from "./contextAgentSettingsControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Translate = ReturnType<typeof useGT>;

const SUMMARY_START_LIMIT = 50;

/**
 * The app's memory settings: how long conversations are sent, where search looks, how the
 * vectors are made, and the import of other coding agents' conversations.
 */
export function MemorySections(props: {
  readonly settings: ContextAgentAppSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const { settings, controls } = props;
  return (
    <>
      <SettingsSection
        title={gt({ context: "what the context-agent app remembers of conversations" })`Memory`}
      >
        <SummaryStartRow percent={settings.conversation.summaryStartPercent} controls={controls} />
        <CrossProjectRecallRow enabled={settings.recall.crossProjectRecall} controls={controls} />
        <ProjectsFoundByOthersRow projects={settings.recall.projects} controls={controls} />
      </SettingsSection>
      <SettingsSection title={gt`Memory search`}>
        <EmbeddingModeRow embedding={settings.embedding} controls={controls} />
        <WebGpuRow embedding={settings.embedding} controls={controls} />
        {settings.modelDownloads.map((download) => (
          <ModelDownloadRow key={download.purpose} download={download} controls={controls} />
        ))}
        <MemoryRepairRow repair={settings.embedding.repair} />
        {settings.interpretation.failed > 0 ? (
          <FailedInterpretationsRow failed={settings.interpretation.failed} controls={controls} />
        ) : null}
      </SettingsSection>
      <ImportsSection imports={settings.imports} controls={controls} />
    </>
  );
}

/**
 * The app's conversations come into T3 through the project import, like other agents' threads, so
 * this opens that step of the welcome page.
 */
export function ConversationImportSection(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  return (
    <SettingsSection
      title={gt({ context: "the context-agent app's conversations" })`Conversations`}
    >
      <SettingsRow
        title={gt`Import the app's conversations as threads`}
        description={gt`Each open conversation of the app becomes a thread in its project and carries on the same conversation, with its memory and Goal. A conversation a thread already holds is not imported again, and the ones the app imported from Claude Code or Codex come in from their own transcripts.`}
        control={
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/welcome" hash={`projects:${props.environmentId}`} />}
          >
            <T context="verb, opens a page">Open</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}

function SummaryStartRow(props: { readonly percent: number; readonly controls: Controls }) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  // Null follows the app's value; typing keeps the draft until it is saved.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? String(props.percent);
  const typed = wholeNumber(shown);
  const valid = typed !== null && typed <= SUMMARY_START_LIMIT;
  return (
    <SettingsRow
      {...searchable("context-agent-summary-start")}
      description={gt`Turns go to the model as written until its context is this full, in percent. After that, earlier turns go as a summary, and the full text stays in memory for the model to read again. 0 summarizes from the start; 50 is the most. Applies from the next answer.`}
      control={
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid || typed === props.percent) return;
            void props.controls
              .run(
                { _tag: "SetSummaryStart", percent: typed },
                gt`Could not change when summaries start`,
              )
              .then((saved) => {
                if (saved) setDraft(null);
              });
          }}
        >
          <Input
            type="number"
            size="sm"
            className="w-20"
            min={0}
            max={SUMMARY_START_LIMIT}
            step={5}
            aria-label={gt`Summary start, in percent of the context`}
            value={shown}
            disabled={props.controls.disabled}
            onValueChange={setDraft}
          />
          <Button
            type="submit"
            size="xs"
            disabled={props.controls.disabled || !valid || typed === props.percent}
          >
            {gt({ context: "verb" })`Save`}
          </Button>
        </form>
      }
    />
  );
}

function CrossProjectRecallRow(props: { readonly enabled: boolean; readonly controls: Controls }) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const row = searchable("context-agent-cross-project-recall");
  return (
    <SettingsRow
      {...row}
      description={gt`Memory search also finds other projects' conversations, except projects kept out of it.`}
      control={
        <Switch
          checked={props.enabled}
          disabled={props.controls.disabled}
          aria-label={row.title}
          onCheckedChange={(checked) =>
            void props.controls.run(
              { _tag: "SetCrossProjectRecall", enabled: Boolean(checked) },
              gt`Could not change where memory search looks`,
            )
          }
        />
      }
    />
  );
}

function ProjectsFoundByOthersRow(props: {
  readonly projects: ReadonlyArray<ContextAgentRecallProject>;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  return (
    <SettingsRow
      {...searchable("context-agent-projects-found-by-others")}
      description={gt`A project turned off here stays out of other projects' memory search. Its own conversations still find it.`}
    >
      {props.projects.length === 0 ? (
        <p className="pb-2 text-xs text-muted-foreground">
          <T>The context-agent app has no projects yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col pb-2">
          {props.projects.map((project) => (
            <li
              key={project.id}
              className="flex items-center gap-2 border-border/60 border-t py-1.5 first:border-t-0"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{project.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{project.root}</span>
              </span>
              <Switch
                checked={project.foundByOtherProjects}
                disabled={props.controls.disabled}
                aria-label={gt`Let other projects find ${{ project: project.name }}'s memory`}
                onCheckedChange={(checked) =>
                  void props.controls.run(
                    {
                      _tag: "SetProjectFoundByOthers",
                      projectId: project.id,
                      found: Boolean(checked),
                    },
                    gt`Could not change whether other projects find this project`,
                  )
                }
              />
            </li>
          ))}
        </ul>
      )}
    </SettingsRow>
  );
}

/** Where the embedding model runs now, in words; the welcome page says it too. */
export const runnerText = (embedding: ContextAgentEmbeddingSettings, gt: Translate) => {
  const { runner } = embedding;
  if (runner._tag === "Other") return null;
  if (runner.device === null)
    return gt`${{ mode: runner.mode.toUpperCase() }} mode, not loaded yet. The model loads with the first statement it embeds.`;
  if (runner.mode === "cpu") return gt`Running on the CPU.`;
  return runner.device === "webgpu"
    ? gt`Running on the GPU through WebGPU.`
    : gt`GPU mode, running on the CPU: WebGPU is missing, so the GPU model makes the same vectors more slowly.`;
};

function EmbeddingModeRow(props: {
  readonly embedding: ContextAgentEmbeddingSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const row = searchable("context-agent-embedding");
  const { embedding } = props;
  const modes: { readonly [Mode in ContextAgentEmbeddingMode]: string } = {
    auto: gt({ context: "where embedding runs" })`Automatic`,
    cpu: "CPU",
    gpu: gt`GPU (faster)`,
  };
  const restarts =
    embedding.runner._tag === "Local" && embedding.runner.mode !== embedding.nextMode;
  const status = [
    runnerText(embedding, gt),
    restarts
      ? gt`After the app restarts it runs in ${{ mode: embedding.nextMode.toUpperCase() }} mode, and makes the vectors again if that mode has none. Text search works meanwhile.`
      : null,
    embedding.unindexed > 0
      ? gt`${plural(
          { count: embedding.unindexed },
          {
            one: part`${{ count: embedding.unindexed }} statement has no vector yet.`,
            other: part`${{ count: embedding.unindexed }} statements have no vector yet.`,
          },
        )} Recent conversations go first.`
      : null,
  ].filter((line) => line !== null);
  return (
    <SettingsRow
      {...row}
      description={gt`Memory search finds your and the model's statements by meaning with vectors; tool records are found by their text. The CPU uses several cores while it makes vectors. The GPU uses far less CPU and is about five times faster. Automatic is the GPU, and runs the same model on the CPU when WebGPU is missing. A change applies when the app next starts.`}
      status={status.length === 0 ? undefined : status.join(" ")}
      control={
        <Select
          value={embedding.mode}
          disabled={props.controls.disabled}
          onValueChange={(mode) => {
            if (mode === null || mode === embedding.mode) return;
            void props.controls.run(
              { _tag: "SetEmbeddingMode", mode },
              gt`Could not change where embedding runs`,
            );
          }}
        >
          <SelectTrigger aria-label={row.title} size="sm" className="w-40">
            <SelectValue>{modes[embedding.mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="auto">{modes.auto}</SelectItem>
            <SelectItem value="cpu">{modes.cpu}</SelectItem>
            <SelectItem value="gpu">{modes.gpu}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

const webGpuFailureText = (failure: ContextAgentWebGpuFailure, gt: Translate) =>
  ({
    noDevice: gt`No WebGPU device was found.`,
    workerLoadFailed: gt`The embedding worker could not load the model.`,
    workerRunFailed: gt`The embedding worker could not embed a test statement.`,
    workerLost: gt`The embedding worker ended without answering.`,
    testFailed: gt`The test embedding failed.`,
    other: gt`Something went wrong while checking.`,
  })[failure];

function WebGpuRow(props: {
  readonly embedding: ContextAgentEmbeddingSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const check = props.embedding.webGpu;
  const checking = check._tag === "Checking";
  const description =
    check._tag === "Unchecked"
      ? gt`Not checked yet.`
      : check._tag === "Checking"
        ? gt`Checking. The first check downloads the GPU model, about 570 MB.`
        : check._tag === "Available"
          ? gt`Available, checked ${{ time: formatDateTimeTimestamp(check.checkedAt, timestampFormat) }}.`
          : gt`Unavailable, checked ${{ time: formatDateTimeTimestamp(check.checkedAt, timestampFormat) }}. ${{ reason: webGpuFailureText(check.failure, gt) }}`;
  return (
    <SettingsRow
      {...searchable("context-agent-webgpu")}
      description={description}
      control={
        <Button
          size="xs"
          variant="outline"
          disabled={props.controls.disabled || checking}
          onClick={() =>
            void props.controls.run({ _tag: "CheckWebGpu" }, gt`Could not check WebGPU`)
          }
        >
          {checking ? <Spinner size="sm" /> : null}
          {gt({ context: "check whether WebGPU works" })`Check again`}
        </Button>
      }
    />
  );
}

const purposeName = (purpose: ContextAgentModelPurpose, gt: Translate) =>
  ({
    embedding: gt`Embedding model`,
    rerank: gt`Search result ranking model`,
    gpuCheck: gt`Embedding model for the WebGPU check`,
  })[purpose];

const timeLeftText = (secondsLeft: number, gt: Translate) => {
  if (secondsLeft < 60) return gt`under a minute left`;
  const minutes = Math.round(secondsLeft / 60);
  return minutes < 60
    ? gt`about ${{ minutes }} min left`
    : gt`about ${{ hours: Math.floor(minutes / 60) }} h ${{ minutes: minutes % 60 }} min left`;
};

function ModelDownloadRow(props: {
  readonly download: ContextAgentModelDownload;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const { download } = props;
  const title = purposeName(download.purpose, gt);
  if (download._tag === "Failed")
    return (
      <SettingsRow
        title={title}
        description={gt`Could not download ${{ model: download.model }}. Check the network and try again.`}
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={props.controls.disabled}
            onClick={() =>
              void props.controls.run(
                { _tag: "RetryModelDownload", purpose: download.purpose },
                gt`Could not download the model again`,
              )
            }
          >
            {gt`Try again`}
          </Button>
        }
      />
    );
  const { loadedBytes, totalBytes, secondsLeft } = download;
  const amount =
    totalBytes === 0
      ? gt`Finding the download size`
      : loadedBytes >= totalBytes
        ? gt`Downloaded; loading the model`
        : gt`${{ loaded: formatBytes(loadedBytes) }} of ${{ total: formatBytes(totalBytes) }} (${{ percent: Math.round((loadedBytes / totalBytes) * 100) }}%)`;
  return (
    <SettingsRow
      title={title}
      description={gt`Downloading ${{ model: download.model }}`}
      status={secondsLeft === null ? amount : `${amount} · ${timeLeftText(secondsLeft, gt)}`}
      control={
        <progress
          aria-label={gt`${{ model: title }} download`}
          className="block h-1 w-40 appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
          // Without sizes the bar has no value and shows that it waits.
          {...(totalBytes === 0
            ? {}
            : { value: Math.min(loadedBytes, totalBytes), max: totalBytes })}
        />
      }
    />
  );
}

/** The automatic check says something only while it runs, when it failed or when it fixed links. */
function MemoryRepairRow(props: { readonly repair: ContextAgentMemoryRepair }) {
  const gt = useGT();
  const { repair } = props;
  const fixed = repair.repairedEdges + repair.suppressedEdges + repair.retiredTopics;
  const status =
    repair.status === "pending"
      ? gt`The app checks the stored memory soon.`
      : repair.status === "running"
        ? gt`Checking the stored memory.`
        : repair.status === "failed"
          ? gt`The check failed: ${{ error: repair.error ?? "" }}`
          : fixed > 0
            ? gt`Fixed ${{ repaired: repair.repairedEdges }} evidence links and ${{ suppressed: repair.suppressedEdges }} meaning links, and retired ${{ retired: repair.retiredTopics }} stray topics.`
            : null;
  if (status === null) return null;
  return (
    <SettingsRow
      title={gt`Memory link check`}
      description={gt`Checks the memory links earlier versions left wrong. Statements and sound vectors are kept, and corrections stay as they are.`}
      status={status}
    />
  );
}

function FailedInterpretationsRow(props: { readonly failed: number; readonly controls: Controls }) {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`${plural(
        { count: props.failed },
        {
          one: part`${{ count: props.failed }} statement not interpreted`,
          other: part`${{ count: props.failed }} statements not interpreted`,
        },
      )}`}
      description={gt`The model could not give these statements topics and corrections, so memory search may show what was already corrected. Trying again interprets a few after each answer.`}
      control={
        <Button
          size="xs"
          variant="outline"
          disabled={props.controls.disabled}
          onClick={() =>
            void props.controls.run(
              { _tag: "RetryInterpretation" },
              gt`Could not interpret the statements again`,
            )
          }
        >
          {gt`Try again`}
        </Button>
      }
    />
  );
}

const sourceName = (source: ContextAgentImportSource) =>
  ({ claudeCode: "Claude Code", codex: "Codex CLI" })[source];

const activityText = (
  activity: ContextAgentImportActivity | null,
  gt: Translate,
  time: (iso: string) => string,
) => {
  if (activity === null) return null;
  if (activity._tag === "Crashed")
    return gt`The import stopped partway at ${{ time: time(activity.finishedAt) }}. ${{
      reason: {
        start: gt`It could not start.`,
        count: gt`It could not count the conversations.`,
        pass: gt`It failed while reading conversations.`,
        lost: gt`It was cut off.`,
      }[activity.reason],
    }}`;
  const failed =
    activity.failed > 0
      ? gt`${plural(
          { count: activity.failed },
          {
            one: part`${{ count: activity.failed }} could not be read.`,
            other: part`${{ count: activity.failed }} could not be read.`,
          },
        )}`
      : null;
  const progress =
    activity._tag === "Running"
      ? gt`Reading conversations: ${{ checked: activity.checked.toLocaleString() }} of ${{ total: activity.total.toLocaleString() }} checked, ${{ written: activity.written.toLocaleString() }} memory nodes added.`
      : gt`At ${{ time: time(activity.finishedAt) }}, checked ${{ checked: activity.checked.toLocaleString() }} conversations and added ${{ written: activity.written.toLocaleString() }} memory nodes.`;
  return failed === null ? progress : `${progress} ${failed}`;
};

const watchText = (watch: ContextAgentImportWatch, gt: Translate) =>
  watch._tag === "Healthy"
    ? gt`Watching.`
    : watch._tag === "Retrying"
      ? gt`Retrying, ${{ attempt: watch.attempt }} of ${{ of: watch.of }}.`
      : watch._tag === "Exhausted"
        ? gt`Stopped retrying after the same failure kept coming. Find the cause, then restart it.`
        : gt`Stopped by a fault.`;

const unplacedText = (reason: ContextAgentUnplacedReason, gt: Translate) =>
  ({
    missing: gt`The folder is gone.`,
    notFolder: gt`It is not a folder.`,
    overlapsAppStorage: gt`This app's storage folder is inside it, or it is inside that folder.`,
    unknownConversation: gt`Which conversation it holds is unknown.`,
    noProject: gt`No project was found for it.`,
    other: gt`It cannot be a project.`,
  })[reason];

const importFailureText = (reason: ContextAgentImportFailureReason, gt: Translate) =>
  ({
    unreadable: gt`The file could not be read.`,
    notFound: gt`The file was not found.`,
    permissionDenied: gt`There is no permission to read the file.`,
    badFormat: gt`The conversation's format could not be read.`,
    decompressFailed: gt`The compressed conversation could not be unpacked.`,
    storeFailed: gt`Memory storage could not be written.`,
    unexpected: gt`An unexpected error happened.`,
    interrupted: gt`The import was interrupted.`,
    other: gt`It could not be imported.`,
  })[reason];

function ImportsSection(props: {
  readonly imports: ContextAgentImportSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const time = (iso: string) => formatDateTimeTimestamp(iso, timestampFormat);
  const { imports, controls } = props;
  const reading = imports.activity?._tag === "Running";
  const watchRow = searchable("context-agent-import-watch");
  const interpretRow = searchable("context-agent-import-interpret");
  const stalled = imports.watch?._tag === "Exhausted" || imports.watch?._tag === "Defected";
  const importStatus = [
    activityText(imports.activity, gt, time),
    imports.unindexed > 0
      ? gt`${plural(
          { count: imports.unindexed },
          {
            one: part`${{ count: imports.unindexed }} imported statement is still being indexed.`,
            other: part`${{ count: imports.unindexed }} imported statements are still being indexed.`,
          },
        )} Recent conversations go first, and text search finds them meanwhile.`
      : null,
  ].filter((line) => line !== null);
  return (
    <SettingsSection title={gt`Conversation imports`}>
      <SettingsRow
        {...searchable("context-agent-imports")}
        description={gt`Brings the conversations Claude Code and Codex CLI left on this computer into memory, tool calls and results included, so old conversations keep their evidence. The files are only read. The folder a conversation happened in becomes a project, so agents can read and change its files; archive the projects you do not need from the sidebar.`}
        status={importStatus.length === 0 ? undefined : importStatus.join(" ")}
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={controls.disabled || reading}
            onClick={() => void controls.run({ _tag: "RunImport" }, gt`Could not start the import`)}
          >
            {reading ? <Spinner size="sm" /> : null}
            {reading ? gt`Importing` : gt`Import now`}
          </Button>
        }
      />
      <SettingsRow
        {...watchRow}
        description={gt`Reads new conversations every five minutes. Turning it on also reads what is there now.`}
        status={
          imports.watching && imports.watch !== null ? watchText(imports.watch, gt) : undefined
        }
        control={
          <div className="flex items-center gap-2">
            {imports.watching && stalled ? (
              <Button
                size="xs"
                variant="outline"
                disabled={controls.disabled}
                onClick={() =>
                  void controls.run(
                    { _tag: "RestartImportWatch" },
                    gt`Could not restart the import`,
                  )
                }
              >
                {gt({ context: "restart the import that runs every five minutes" })`Restart`}
              </Button>
            ) : null}
            <Switch
              checked={imports.watching}
              disabled={controls.disabled}
              aria-label={watchRow.title}
              onCheckedChange={(checked) =>
                void controls.run(
                  { _tag: "SetImportWatch", enabled: Boolean(checked) },
                  gt`Could not change the import`,
                )
              }
            />
          </div>
        }
      />
      <SettingsRow
        {...interpretRow}
        description={gt`Gives them topics and sorts out corrections and retractions. It uses the model, a little after each answer.`}
        control={
          <Switch
            checked={imports.interpret}
            disabled={controls.disabled}
            aria-label={interpretRow.title}
            onCheckedChange={(checked) =>
              void controls.run(
                { _tag: "SetImportInterpret", interpret: Boolean(checked) },
                gt`Could not change the import`,
              )
            }
          />
        }
      />
      {imports.sources.map((source) => (
        <SettingsRow
          key={source.source}
          title={sourceName(source.source)}
          description={[
            // Two counts, not "x of y": conversations read before stay counted after their files go.
            gt`Found ${{ transcripts: source.transcripts.toLocaleString() }} conversations on this computer. Read ${{ migrated: source.migrated.toLocaleString() }} into ${{ nodes: source.nodes.toLocaleString() }} memory nodes.`,
            source.failed > 0
              ? gt`${plural(
                  { count: source.failed },
                  {
                    one: part`${{ count: source.failed }} could not be read.`,
                    other: part`${{ count: source.failed }} could not be read.`,
                  },
                )}`
              : null,
          ]
            .filter((line) => line !== null)
            .join(" ")}
          status={source.root}
        />
      ))}
      {imports.unplaced.length > 0 ? (
        <SettingsRow
          title={gt`Folders not imported`}
          description={gt`These folders cannot be projects, so their conversations were not imported.`}
        >
          <ul className="flex flex-col gap-1 pb-2 text-xs">
            {imports.unplaced.map((folder) => (
              <li key={`${folder.folder}:${folder.reason}`} className="[overflow-wrap:anywhere]">
                <span className="font-mono">{folder.folder}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  {gt`${plural(
                    { count: folder.transcripts },
                    {
                      one: part`${{ count: folder.transcripts }} conversation`,
                      other: part`${{ count: folder.transcripts }} conversations`,
                    },
                  )}. ${{ reason: unplacedText(folder.reason, gt) }}`}
                </span>
              </li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
      {imports.failures.length > 0 ? (
        <SettingsRow
          title={gt`Conversations not read`}
          description={gt`The next import tries these again.`}
        >
          <ul className="flex flex-col gap-1 pb-2 text-xs">
            {imports.failures.map((failure) => (
              <li key={failure.path} className="[overflow-wrap:anywhere]">
                <span className="font-mono">{failure.path}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  {failure.reasons.map((reason) => importFailureText(reason, gt)).join(" ")}
                </span>
              </li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}
