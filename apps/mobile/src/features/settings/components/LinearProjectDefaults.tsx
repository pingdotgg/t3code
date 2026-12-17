import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  LinearAgentInstall,
  LinearAgentProjectOption,
  LinearAgentStatus,
  PipelineId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { SearchField } from "../../../components/ui/SearchField";
import { linearAgentEnvironment } from "../../../state/linearAgent";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SelectRow } from "../SettingsScheduledTasksRouteScreen";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const SEARCH_DELAY_MS = 250;
const REMOVE = "__remove__";

type Projects =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly projects: ReadonlyArray<LinearAgentProjectOption> }
  | { readonly kind: "failed"; readonly message: string };

function failureText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

/** The pipeline sessions on issues of a Linear project start by default, one workspace at a time. */
export function LinearProjectDefaults(props: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  readonly install: LinearAgentInstall;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const { environmentId, install } = props;
  const saveDefault = useAtomCommand(linearAgentEnvironment.saveProjectDefault, {
    reportFailure: false,
  });
  const listProjects = useAtomCommand(linearAgentEnvironment.listProjects, {
    reportFailure: false,
  });
  const pipelines =
    useEnvironmentQuery(serverEnvironment.pipelinesLive({ environmentId, input: {} })).data
      ?.pipelines ?? [];
  const [failure, setFailure] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [projects, setProjects] = useState<Projects>({ kind: "loading" });
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<LinearAgentProjectOption | null>(null);
  const [pipelineId, setPipelineId] = useState<PipelineId | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inputRef = useRef<TextInputInstance | null>(null);

  const entries = props.status.projectDefaults.filter(
    (entry) => entry.organizationId === install.organizationId,
  );
  const pipelineName = (id: string) => pipelines.find((pipeline) => pipeline.id === id)?.name;
  const pipelineActions = (current: string | null): MenuAction[] =>
    pipelines.map((pipeline) => ({
      id: pipeline.id,
      title: pipeline.name,
      state: pipeline.id === current ? "on" : "off",
    }));

  const save = async (
    project: { readonly id: string; readonly name: string },
    next: PipelineId | null,
  ) => {
    setFailure(null);
    const result = await saveDefault({
      environmentId,
      input: {
        organizationId: install.organizationId,
        linearProjectId: project.id,
        linearProjectName: project.name,
        defaultPipelineId: next,
      },
    });
    if (result._tag !== "Success") {
      setFailure(failureText(result, gt`Could not save the project default.`));
      return false;
    }
    return true;
  };

  const load = async (query: string) => {
    const result = await listProjects({
      environmentId,
      input: { organizationId: install.organizationId, ...(query === "" ? {} : { search: query }) },
    });
    setProjects(
      result._tag === "Success"
        ? { kind: "ready", projects: result.value.projects }
        : {
            kind: "failed",
            message: failureText(result, gt`Could not load the projects from Linear.`),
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

  const footer = [
    gt`An issue in a Linear project starts its pipeline when nothing else asks for one. A label or a command in the mention wins.`,
    failure,
  ]
    .filter((line): line is string => line !== null)
    .join("\n\n");

  return (
    <SettingsSection
      title={gt`Linear project defaults · ${{ workspace: install.organizationName }}`}
      footer={footer}
    >
      {entries.map((entry, index) => {
        const name = pipelineName(entry.defaultPipelineId);
        return (
          <SelectRow
            key={entry.linearProjectId}
            borderTop={index > 0}
            label={entry.linearProjectName}
            value={name ?? gt`Pipeline missing`}
            actions={
              props.locked
                ? []
                : [
                    ...pipelineActions(name === undefined ? null : entry.defaultPipelineId),
                    { id: REMOVE, title: gt`Remove`, attributes: { destructive: true } },
                  ]
            }
            onSelect={(id) => {
              const project = { id: entry.linearProjectId, name: entry.linearProjectName };
              void save(project, id === REMOVE ? null : (id as PipelineId));
            }}
          />
        );
      })}
      {adding ? (
        <View className="gap-2 border-t border-border-subtle p-4">
          <SearchField
            inputRef={inputRef}
            autoFocus={false}
            accessibilityLabel={gt`Search Linear projects`}
            clearAccessibilityLabel={gt`Clear search`}
            placeholder={gt`Search Linear projects`}
            value={search}
            onChangeText={onSearch}
            onClear={() => onSearch("")}
          />
          {projects.kind === "loading" ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Loading projects…`}
            </Text>
          ) : null}
          {projects.kind === "failed" ? (
            <Text textRole="footnote" className="text-destructive">
              {projects.message}
            </Text>
          ) : null}
          {projects.kind === "ready" && projects.projects.length === 0 ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`No Linear projects found.`}
            </Text>
          ) : null}
          {projects.kind === "ready"
            ? projects.projects.map((project) => (
                <SettingsRow
                  key={project.id}
                  icon={picked?.id === project.id ? "checkmark.circle.fill" : "circle"}
                  label={project.name}
                  value={project.teamKeys.join(", ")}
                  valuePosition="trailing"
                  onPress={() => setPicked(project)}
                />
              ))
            : null}
        </View>
      ) : null}
      {adding ? (
        <>
          <SelectRow
            borderTop
            label={gt`Pipeline`}
            value={
              (pipelineId === null ? undefined : pipelineName(pipelineId)) ?? gt`Choose a pipeline`
            }
            actions={pipelineActions(pipelineId)}
            onSelect={(id) => setPipelineId(id as PipelineId)}
          />
          <SettingsRow
            icon="checkmark"
            label={gt`Add`}
            disabled={picked === null || pipelineId === null}
            onPress={() => void add()}
          />
          <SettingsRow icon="xmark" label={gt`Cancel`} onPress={() => setAdding(false)} />
        </>
      ) : (
        <SettingsRow
          icon="plus"
          label={gt`Add project default`}
          disabled={props.locked}
          onPress={open}
        />
      )}
    </SettingsSection>
  );
}
