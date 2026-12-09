import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SandboxBuildBaseImageStage,
  SandboxStatusInput,
  SandboxStatusResult,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  BoxIcon,
  HammerIcon,
  LayersIcon,
  LoaderCircleIcon,
  XIcon,
} from "lucide-react";
import { type Dispatch, type SetStateAction, useRef, useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  isSandboxCancelledError,
  sandboxEnvironment,
  streamSandboxBuildBaseImage,
  useSandboxDefaultProfileOverride,
} from "../../state/sandbox";
import {
  parseSandboxImageCommandsText,
  validateSandboxImageCommands,
} from "../../state/sandbox.logic";
import {
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
} from "../BranchToolbarSandboxSelector.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

interface BaseImageBuildOperation {
  readonly mode: "build" | "bake";
  readonly stage: SandboxBuildBaseImageStage;
  readonly stageLabel: string;
  readonly logs: ReadonlyArray<string>;
  readonly error: string | null;
  readonly running: boolean;
}

const MAX_BUILD_LOG_LINES = 60;
const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};
const NO_SANDBOX_STATUS_ATOM = Atom.make<AsyncResult.AsyncResult<SandboxStatusResult, unknown>>(
  AsyncResult.initial(true),
).pipe(Atom.withLabel("project-sandbox-settings:no-host"));

function appendBuildLogLine(
  existing: ReadonlyArray<string>,
  line: string | undefined,
): ReadonlyArray<string> {
  if (!line) return existing;
  const trimmed = line.trimEnd();
  if (!trimmed) return existing;
  const next = [...existing, trimmed];
  return next.length > MAX_BUILD_LOG_LINES ? next.slice(-MAX_BUILD_LOG_LINES) : next;
}

async function runBaseImageBuildFlow(input: {
  readonly environmentId: EnvironmentId;
  readonly mode: "build" | "bake";
  readonly profile: string | undefined;
  readonly baseImage: string | undefined;
  readonly imageCommands: ReadonlyArray<string>;
  readonly setupCmd: string | undefined;
  readonly projectCwd: string | undefined;
  readonly preparingLabel: string;
  readonly builtTitlePrefix: string;
  readonly builtDescription: string;
  readonly failedTitle: string;
  readonly abortControllerRef: { current: AbortController | null };
  readonly setOperation: Dispatch<SetStateAction<BaseImageBuildOperation | null>>;
  readonly onBuilt: (imageId: string) => void;
}) {
  const controller = new AbortController();
  input.abortControllerRef.current = controller;
  input.setOperation({
    mode: input.mode,
    stage: "preparing",
    stageLabel: input.preparingLabel,
    logs: [],
    error: null,
    running: true,
  });

  await streamSandboxBuildBaseImage({
    environmentId: input.environmentId,
    rpcInput: {
      mode: input.mode,
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.baseImage ? { baseImage: input.baseImage } : {}),
      ...(input.imageCommands.length > 0 ? { imageCommands: [...input.imageCommands] } : {}),
      ...(input.mode === "bake" && input.setupCmd ? { setupCmd: input.setupCmd } : {}),
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    },
    signal: controller.signal,
    onEvent: (event) => {
      if (controller.signal.aborted) return;
      input.setOperation((previous) => ({
        mode: input.mode,
        stage: event.stage,
        stageLabel: event.message,
        logs: appendBuildLogLine(previous?.logs ?? [], event.logLine),
        error: event.stage === "error" ? (event.error ?? event.message) : null,
        running: event.stage !== "ready" && event.stage !== "error",
      }));
    },
  })
    .then((event) => {
      if (controller.signal.aborted || !event.imageId) return;
      input.onBuilt(event.imageId);
      input.setOperation(null);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `${input.builtTitlePrefix}: ${event.imageId}`,
          description: input.builtDescription,
        }),
      );
    })
    .catch((error: unknown) => {
      if (isSandboxCancelledError(error) || controller.signal.aborted) {
        input.setOperation(null);
        return;
      }
      const message = error instanceof Error ? error.message : input.failedTitle;
      input.setOperation((previous) =>
        previous
          ? {
              ...previous,
              stage: "error",
              stageLabel: input.failedTitle,
              error: message,
              running: false,
            }
          : {
              mode: input.mode,
              stage: "error",
              stageLabel: input.failedTitle,
              logs: [],
              error: message,
              running: false,
            },
      );
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: input.failedTitle,
          description: message,
        }),
      );
    })
    .finally(() => {
      if (input.abortControllerRef.current === controller) {
        input.abortControllerRef.current = null;
      }
    });
}

/** Per-project container base image, Dockerfile layers, and prebuilt/baked image builder. */
export function ProjectSandboxSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateScopedSettings = useUpdateScopedSettings();
  const baseImageMixed = useScopedSettingsMixed(["sandboxBaseImage", "sandboxBaseImagePrebuilt"]);
  const commandsMixed = useScopedSettingsMixed(["sandboxImageCommands"]);

  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId =
    localEnvironmentId ?? primaryEnvironmentId ?? connectedEnvironments[0]?.environmentId ?? null;
  const projectCwd =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members[0]?.workspaceRoot
      : undefined;
  const statusInput: SandboxStatusInput = projectCwd ? { projectCwd } : EMPTY_SANDBOX_STATUS_INPUT;
  const statusResult = useAtomValue(
    hostEnvironmentId
      ? sandboxEnvironment.status({ environmentId: hostEnvironmentId, input: statusInput })
      : NO_SANDBOX_STATUS_ATOM,
  );
  const statusData: SandboxStatusResult | null = selectEnvironmentQueryData(statusResult);
  const defaultProfileOverride = useSandboxDefaultProfileOverride();
  const profiles = statusData?.profiles ?? [];
  const defaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    statusData?.defaultProfile ?? null,
    defaultProfileOverride,
  );

  const savedBaseImage = settings.sandboxBaseImage ?? "";
  const [lastSavedBaseImage, setLastSavedBaseImage] = useState(savedBaseImage);
  const [baseImageDraft, setBaseImageDraft] = useState(savedBaseImage);
  if (savedBaseImage !== lastSavedBaseImage) {
    setLastSavedBaseImage(savedBaseImage);
    setBaseImageDraft(savedBaseImage);
  }

  const savedCommandsText = settings.sandboxImageCommands.join("\n");
  const [lastSavedCommandsText, setLastSavedCommandsText] = useState(savedCommandsText);
  const [commandsDraft, setCommandsDraft] = useState(savedCommandsText);
  if (savedCommandsText !== lastSavedCommandsText) {
    setLastSavedCommandsText(savedCommandsText);
    setCommandsDraft(savedCommandsText);
  }

  const [selectedProfile, setSelectedProfile] = useState<string | undefined>(undefined);
  const [setupCmdDraft, setSetupCmdDraft] = useState("");
  const [operation, setOperation] = useState<BaseImageBuildOperation | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const effectiveProfile = resolveEffectiveProfile(profiles, defaultProfile, selectedProfile);
  const parsedCommands = parseSandboxImageCommandsText(commandsDraft);
  const commandValidationError = validateSandboxImageCommands(commandsDraft.split(/\r?\n/));
  const isBuilding = Boolean(operation?.running);
  const canEdit = connectedEnvironments.length > 0;

  const commitBaseImage = (rawValue: string) => {
    const trimmed = rawValue.trim();
    const nextValue = trimmed.length > 0 ? trimmed : null;
    if (nextValue === settings.sandboxBaseImage) return;
    updateScopedSettings({
      sandboxBaseImage: nextValue,
      ...(nextValue === null && settings.sandboxBaseImagePrebuilt
        ? { sandboxBaseImagePrebuilt: false }
        : {}),
    });
  };

  const commitCommands = (rawText: string) => {
    if (validateSandboxImageCommands(rawText.split(/\r?\n/)) !== null) return;
    const next = parseSandboxImageCommandsText(rawText);
    const same =
      next.length === settings.sandboxImageCommands.length &&
      next.every((value, index) => value === settings.sandboxImageCommands[index]);
    if (same) return;
    updateScopedSettings({ sandboxImageCommands: next });
  };

  const startBuild = (mode: "build" | "bake") => {
    if (!hostEnvironmentId || isBuilding || commandValidationError !== null) return;
    const trimmedBase = baseImageDraft.trim();
    const buildBaseImage = settings.sandboxBaseImagePrebuilt ? undefined : trimmedBase || undefined;
    const trimmedSetupCmd = setupCmdDraft.trim() || undefined;
    void runBaseImageBuildFlow({
      environmentId: hostEnvironmentId,
      mode,
      profile: effectiveProfile ?? undefined,
      baseImage: buildBaseImage,
      imageCommands: parsedCommands,
      setupCmd: trimmedSetupCmd,
      projectCwd,
      preparingLabel:
        mode === "bake"
          ? gt`Preparing repository and dependency image bake…`
          : gt`Preparing custom base image build…`,
      builtTitlePrefix: mode === "bake" ? gt`Baked project image` : gt`Built project image`,
      builtDescription: gt`Saved as the prebuilt base image for new sandboxes in this project.`,
      failedTitle:
        mode === "bake" ? gt`Failed to bake project image` : gt`Failed to build base image`,
      abortControllerRef,
      setOperation,
      onBuilt: (imageId) => {
        setLastSavedBaseImage(imageId);
        setBaseImageDraft(imageId);
        updateScopedSettings({
          sandboxBaseImage: imageId,
          sandboxBaseImagePrebuilt: true,
          ...(commandValidationError === null ? { sandboxImageCommands: parsedCommands } : {}),
        });
      },
    });
  };

  const cancelBuild = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setOperation(null);
  };

  return (
    <SettingsSection
      id="project-sandbox"
      title={gt`Sandbox base image`}
      icon={<BoxIcon className="size-4" />}
      headerAction={
        settings.sandboxBaseImagePrebuilt && settings.sandboxBaseImage ? (
          <Badge size="sm" variant="info">
            <T>Prebuilt</T>
          </Badge>
        ) : null
      }
    >
      <SettingsRow
        serverScoped
        settingKeys={["sandboxBaseImage", "sandboxBaseImagePrebuilt"]}
        mixed={baseImageMixed}
        {...setting("project-sandbox")}
        title={gt`Base image or prebuilt image ID`}
        description={gt`Container image reference (such as debian:bookworm-slim or ubuntu:24.04) or prebuilt image ID used when creating sandboxes for this project.`}
        onResetOverride={() => {
          setLastSavedBaseImage("");
          setBaseImageDraft("");
          updateScopedSettings({ sandboxBaseImage: null, sandboxBaseImagePrebuilt: false });
        }}
        control={
          <div className="flex w-full min-w-0 flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <Input
              aria-label={gt`Base image or prebuilt image ID`}
              size="compact"
              className="w-full sm:w-64"
              disabled={!canEdit}
              placeholder="debian:bookworm-slim"
              value={baseImageDraft}
              onChange={(event) => setBaseImageDraft(event.target.value)}
              onBlur={() => commitBaseImage(baseImageDraft)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.currentTarget.blur();
                }
              }}
            />
            {settings.sandboxBaseImage !== null || settings.sandboxBaseImagePrebuilt ? (
              <SettingResetButton
                ariaLabel={gt`Clear sandbox base image`}
                tooltip={gt`Clear sandbox base image`}
                onClick={() => {
                  setLastSavedBaseImage("");
                  setBaseImageDraft("");
                  updateScopedSettings({
                    sandboxBaseImage: null,
                    sandboxBaseImagePrebuilt: false,
                  });
                }}
              />
            ) : null}
          </div>
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["sandboxBaseImagePrebuilt"]}
        title={gt`Prebuilt image ID`}
        description={gt`Skip runtime provisioning layers when the base image field holds an already-built sandbox image ID (set automatically by Build or Bake).`}
        control={
          <div className="flex items-center gap-2">
            {settings.sandboxBaseImagePrebuilt ? (
              <Badge size="sm" variant="secondary">
                <T>Prebuilt</T>
              </Badge>
            ) : null}
            <Switch
              checked={settings.sandboxBaseImagePrebuilt}
              disabled={!canEdit || baseImageDraft.trim().length === 0}
              onCheckedChange={(checked) => {
                commitBaseImage(baseImageDraft);
                updateScopedSettings({ sandboxBaseImagePrebuilt: checked });
              }}
            />
          </div>
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["sandboxImageCommands"]}
        mixed={commandsMixed}
        title={gt`Dockerfile build commands`}
        description={gt`One Dockerfile instruction per line (RUN, ENV, WORKDIR, ARG, SHELL, USER) layered onto the base image on build or sandbox creation.`}
        onResetOverride={() => {
          setLastSavedCommandsText("");
          setCommandsDraft("");
          updateScopedSettings({ sandboxImageCommands: [] });
        }}
      >
        <div className="mt-2 space-y-2 pb-2">
          <Textarea
            size="sm"
            rows={3}
            disabled={!canEdit}
            aria-label={gt`Dockerfile build commands`}
            aria-invalid={commandValidationError !== null ? true : undefined}
            placeholder={gt`e.g. RUN apt-get update && apt-get install -y jq`}
            value={commandsDraft}
            onChange={(event) => setCommandsDraft(event.target.value)}
            onBlur={() => commitCommands(commandsDraft)}
          />
          {commandValidationError ? (
            <p className="text-2xs text-destructive-foreground">
              <T>
                Line <Var>{commandValidationError.lineIndex + 1}</Var> must start with RUN, ENV,
                WORKDIR, ARG, SHELL, or USER.
              </T>
            </p>
          ) : settings.sandboxBaseImagePrebuilt ? (
            <p className="text-2xs text-muted-foreground">
              <T>
                Skipped at sandbox startup while Prebuilt image ID is enabled; still applied if you
                re-run Build image or Bake below.
              </T>
            </p>
          ) : null}
        </div>
      </SettingsRow>

      <SettingsRow
        title={gt`Build & bake reusable image`}
        description={gt`Pre-build your image layers or bake the repository and dependency install directly into a reusable image ID for sub-second sandbox boots.`}
      >
        <div className="mt-2 flex flex-col gap-2.5 pb-2">
          <div className="flex flex-wrap items-center gap-2">
            {profiles.length > 0 ? (
              <Select
                value={effectiveProfile ?? ""}
                onValueChange={(nextProfile) => {
                  if (typeof nextProfile === "string" && nextProfile.length > 0) {
                    setSelectedProfile(nextProfile);
                  }
                }}
              >
                <SelectTrigger size="xs">
                  <SelectValue>{effectiveProfile ?? gt`Default profile`}</SelectValue>
                </SelectTrigger>
                <SelectPopup matchTriggerWidth>
                  {profiles.map((profile) => (
                    <SelectItem key={profile.name} value={profile.name}>
                      {profile.name} ({profile.provider})
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            <Input
              aria-label={gt`Setup command for bake (optional)`}
              size="compact"
              className="min-w-48 flex-1"
              disabled={!canEdit || isBuilding}
              placeholder={gt`Optional bake setup cmd (e.g. pnpm install --frozen-lockfile)`}
              value={setupCmdDraft}
              onChange={(event) => setSetupCmdDraft(event.target.value)}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={
                !hostEnvironmentId || !canEdit || isBuilding || commandValidationError !== null
              }
              onClick={() => startBuild("build")}
            >
              <HammerIcon className="size-3" aria-hidden="true" />
              <T>Build image</T>
            </Button>
            <Button
              size="xs"
              disabled={
                !hostEnvironmentId || !canEdit || isBuilding || commandValidationError !== null
              }
              onClick={() => startBuild("bake")}
            >
              <LayersIcon className="size-3" aria-hidden="true" />
              <T>Bake with repo + deps</T>
            </Button>
          </div>

          {operation ? (
            <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  {operation.running ? (
                    <LoaderCircleIcon
                      className="size-3.5 shrink-0 animate-spin text-primary"
                      aria-hidden="true"
                    />
                  ) : (
                    <AlertCircleIcon
                      className="size-3.5 shrink-0 text-destructive-foreground"
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate text-foreground">
                    {operation.error ?? operation.stageLabel}
                  </span>
                </div>
                {operation.running ? (
                  <Button size="xs" variant="ghost" onClick={cancelBuild}>
                    <XIcon className="size-3" aria-hidden="true" />
                    <T>Cancel</T>
                  </Button>
                ) : (
                  <Button size="xs" variant="ghost" onClick={() => setOperation(null)}>
                    <T>Dismiss</T>
                  </Button>
                )}
              </div>
              {operation.logs.length > 0 ? (
                <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-all rounded-md border border-border/60 bg-background/80 p-2 font-mono text-2xs leading-relaxed text-muted-foreground">
                  {operation.logs.join("\n")}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
