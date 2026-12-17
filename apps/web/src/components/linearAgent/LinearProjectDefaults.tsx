import type {
  EnvironmentId,
  LinearAgentInstall,
  LinearAgentProjectOption,
  LinearAgentStatus,
  PipelineId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { linearAgentEnvironment } from "../../state/linearAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { useDraftPipelines } from "../chat/useDraftPipelines";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { linearAgentFailureText } from "./linearAgentShared";

const SEARCH_DELAY_MS = 250;

type Projects =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly projects: ReadonlyArray<LinearAgentProjectOption> }
  | { readonly kind: "failed"; readonly message: string };

/** The pipeline sessions on issues of a Linear project start by default, one workspace at a time. */
export function LinearProjectDefaults({
  environmentId,
  status,
  install,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  readonly install: LinearAgentInstall;
}) {
  const gt = useGT();
  const saveDefault = useAtomCommand(linearAgentEnvironment.saveProjectDefault, {
    reportFailure: false,
  });
  const listProjects = useAtomCommand(linearAgentEnvironment.listProjects, {
    reportFailure: false,
  });
  const { pipelines, loaded: pipelinesLoaded } = useDraftPipelines(environmentId, true);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [projects, setProjects] = useState<Projects>({ kind: "loading" });
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<LinearAgentProjectOption | null>(null);
  const [pipelineId, setPipelineId] = useState<PipelineId | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Search replies can arrive out of order; only the latest request may set the list.
  const latestRequest = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pending search timer must not fire after unmount
  useEffect(() => () => clearTimeout(timer.current), []);

  const entries = status.projectDefaults.filter(
    (entry) => entry.organizationId === install.organizationId,
  );
  const pipelineName = (id: string) => pipelines.find((pipeline) => pipeline.id === id)?.name;
  const noPipelines = pipelinesLoaded && pipelines.length === 0;
  const available =
    projects.kind === "ready"
      ? projects.projects.filter(
          (project) => !entries.some((entry) => entry.linearProjectId === project.id),
        )
      : [];

  const save = async (
    project: { readonly id: string; readonly name: string },
    next: PipelineId | null,
  ) => {
    setFailure(null);
    setBusy(true);
    const result = await saveDefault({
      environmentId,
      input: {
        organizationId: install.organizationId,
        linearProjectId: project.id,
        linearProjectName: project.name,
        defaultPipelineId: next,
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(linearAgentFailureText(result, gt`Could not save the project default.`));
      return false;
    }
    return true;
  };

  const load = async (query: string) => {
    const request = ++latestRequest.current;
    const result = await listProjects({
      environmentId,
      input: { organizationId: install.organizationId, ...(query === "" ? {} : { search: query }) },
    });
    if (request !== latestRequest.current) return;
    setProjects(
      result._tag === "Success"
        ? { kind: "ready", projects: result.value.projects }
        : {
            kind: "failed",
            message: linearAgentFailureText(result, gt`Could not load the projects from Linear.`),
          },
    );
  };

  const open = () => {
    setAdding(true);
    setProjects({ kind: "loading" });
    setSearch("");
    setPicked(null);
    setPipelineId(null);
    void load("");
  };

  const onSearch = (value: string) => {
    setSearch(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(value.trim()), SEARCH_DELAY_MS);
  };

  const add = async () => {
    if (picked === null || pipelineId === null) return;
    if (await save(picked, pipelineId)) setAdding(false);
  };

  return (
    <div className="space-y-2" data-testid="linear-project-defaults">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-medium">
          <T>Linear project defaults</T>
        </h4>
        {adding ? null : (
          <Button
            size="compact"
            variant="outline"
            disabled={busy || pipelines.length === 0}
            onClick={open}
          >
            <PlusIcon />
            <T>Add</T>
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          An issue in a Linear project starts its pipeline when nothing else asks for one. A label
          or a command in the mention wins.
        </T>
      </p>
      {noPipelines ? (
        <p className="text-xs text-muted-foreground">
          <T>Create a pipeline first.</T>
        </p>
      ) : null}
      {entries.map((entry) => {
        const name = pipelineName(entry.defaultPipelineId);
        return (
          <div
            key={entry.linearProjectId}
            className="flex items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-1.5"
          >
            <span className="min-w-0 truncate text-sm">{entry.linearProjectName}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              {name === undefined && pipelinesLoaded ? (
                <Badge variant="warning" size="sm">
                  <T>Pipeline missing</T>
                </Badge>
              ) : null}
              <PipelineSelect
                label={gt`Pipeline for ${{ project: entry.linearProjectName }}`}
                value={name === undefined ? null : entry.defaultPipelineId}
                pipelines={pipelines}
                disabled={busy}
                onChange={(next) =>
                  void save({ id: entry.linearProjectId, name: entry.linearProjectName }, next)
                }
              />
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                aria-label={gt`Remove ${{ project: entry.linearProjectName }}`}
                disabled={busy}
                onClick={() =>
                  void save({ id: entry.linearProjectId, name: entry.linearProjectName }, null)
                }
              >
                <XIcon />
              </Button>
            </div>
          </div>
        );
      })}
      {adding ? (
        <div className="space-y-2 rounded-lg border border-border/60 p-3">
          <Input
            size="sm"
            type="search"
            value={search}
            placeholder={gt`Search Linear projects`}
            aria-label={gt`Search Linear projects`}
            disabled={busy}
            onChange={(event) => onSearch(event.target.value)}
          />
          {projects.kind === "loading" ? <Skeleton className="h-16 w-full" /> : null}
          {projects.kind === "failed" ? (
            <p className="text-xs text-destructive">{projects.message}</p>
          ) : null}
          {projects.kind === "ready" && available.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No Linear projects found.</T>
            </p>
          ) : null}
          {available.length > 0 ? (
            <ul className="max-h-40 overflow-y-auto rounded-md border border-border/60">
              {available.map((project) => (
                <li key={project.id}>
                  <button
                    type="button"
                    className="flex w-full items-baseline justify-between gap-2 px-2.5 py-1 text-start text-sm hover:bg-accent aria-pressed:bg-accent"
                    aria-pressed={picked?.id === project.id}
                    disabled={busy}
                    onClick={() => setPicked(project)}
                  >
                    <span className="min-w-0 truncate">{project.name}</span>
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      {project.teamKeys.join(", ")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex items-center justify-between gap-2">
            <PipelineSelect
              label={gt`Pipeline`}
              value={pipelineId}
              pipelines={pipelines}
              disabled={busy}
              onChange={setPipelineId}
            />
            <div className="flex gap-1.5">
              <Button
                size="compact"
                variant="ghost"
                disabled={busy}
                onClick={() => setAdding(false)}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="compact"
                disabled={busy || picked === null || pipelineId === null}
                onClick={() => void add()}
              >
                <T>Add</T>
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
    </div>
  );
}

function PipelineSelect({
  label,
  value,
  pipelines,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: PipelineId | null;
  readonly pipelines: ReadonlyArray<{ readonly id: PipelineId; readonly name: string }>;
  readonly disabled: boolean;
  readonly onChange: (next: PipelineId) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={value ?? ""}
      disabled={disabled}
      onValueChange={(next) => onChange(next as PipelineId)}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue>
          {pipelines.find((pipeline) => pipeline.id === value)?.name ?? gt`Choose a pipeline`}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {pipelines.map((pipeline) => (
          <SelectItem key={pipeline.id} value={pipeline.id}>
            {pipeline.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
