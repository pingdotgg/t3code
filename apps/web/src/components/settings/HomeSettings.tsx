import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
} from "../../modelSelection";
import { deriveProviderInstanceEntries, providerInstanceEntriesFor } from "../../providerInstances";
import { useThreadShell } from "../../state/entities";
import {
  homeEnvironment,
  homeEnvironmentIdAtom,
  homeThreadIdAtom,
  homeWorkspaceRootAtom,
} from "../../state/home";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const HOME_DESCRIPTION = msg(
  "An agent that can act across all your projects and connected machines. It can answer questions and approve requests for you.",
);

export function HomeSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const environmentId = useAtomValue(homeEnvironmentIdAtom);
  const homeWorkspaceRoot = useAtomValue(homeWorkspaceRootAtom);
  const homeThreadId = useAtomValue(homeThreadIdAtom);
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Home`}>
        {environmentId === null || homeWorkspaceRoot === null ? (
          <SettingsRow
            {...searchableSetting("home")}
            description={gt`Home runs in the desktop app, or on a server started with Home turned on.`}
          />
        ) : homeThreadId === null ? (
          <HomeOffRows environmentId={environmentId} />
        ) : (
          <HomeOnRows
            environmentId={environmentId}
            threadId={homeThreadId}
            homeWorkspaceRoot={homeWorkspaceRoot}
          />
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function reportHomeFailure(title: string, error: unknown, resolve: MessageResolver) {
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : resolve(msg("An error occurred.")),
  });
}

function useNavigateToThread() {
  const navigate = useNavigate();
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
}

function HomeOffRows({ environmentId }: { environmentId: EnvironmentId }) {
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const enable = useAtomCommand(homeEnvironment.enable, { reportFailure: false });
  const navigateToThread = useNavigateToThread();
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const [pending, setPending] = useState(false);

  const entries = providerInstanceEntriesFor(providers, settings, null);
  const usable = (instanceId: string) =>
    entries.some((entry) => entry.instanceId === instanceId && entry.enabled && entry.isAvailable);
  const fallbackEntry = entries.find((entry) => entry.enabled && entry.isAvailable);
  const fallbackModel = fallbackEntry
    ? resolveAppModelSelectionForInstance(fallbackEntry.instanceId, settings, providers, null)
    : null;
  const selection =
    picked ??
    (settings.defaultModelSelection && usable(settings.defaultModelSelection.instanceId)
      ? settings.defaultModelSelection
      : fallbackEntry && fallbackModel
        ? createModelSelection(fallbackEntry.instanceId, fallbackModel)
        : null);

  const turnOn = async () => {
    if (selection === null) return;
    setPending(true);
    const result = await enable({ environmentId, input: { modelSelection: selection } });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(
          messages(msg("Could not turn on Home")),
          squashAtomCommandFailure(result),
          messages,
        );
      }
      return;
    }
    await navigateToThread(environmentId, result.value.threadId);
  };

  return (
    <SettingsRow
      {...searchableSetting("home")}
      description={messages(HOME_DESCRIPTION)}
      control={
        selection === null ? (
          <span className="text-sm text-muted-foreground">
            <T>No providers available.</T>
          </span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onInstanceModelChange={(instanceId, model) =>
                setPicked(createModelSelection(instanceId, model))
              }
            />
            <Button size="sm" disabled={pending} onClick={() => void turnOn()}>
              <T>Turn on Home</T>
            </Button>
          </div>
        )
      }
    />
  );
}

function HomeOnRows(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  homeWorkspaceRoot: string;
}) {
  const { environmentId, threadId, homeWorkspaceRoot } = props;
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors ?? [],
  );
  const startFresh = useAtomCommand(homeEnvironment.startFresh, { reportFailure: false });
  const disable = useAtomCommand(homeEnvironment.disable, { reportFailure: false });
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const navigateToThread = useNavigateToThread();
  const [pending, setPending] = useState(false);

  const modelSelection = thread?.modelSelection ?? null;
  const modelEntry = modelSelection
    ? deriveProviderInstanceEntries(providers).find(
        (entry) => entry.instanceId === modelSelection.instanceId,
      )
    : undefined;
  const model = modelEntry?.models.find((option) => option.slug === modelSelection?.model);
  const modelLabel =
    modelSelection === null
      ? null
      : model
        ? getTriggerDisplayModelName(model, modelEntry?.driverKind)
        : modelSelection.model;

  const runStartFresh = async () => {
    setPending(true);
    const result = await startFresh({ environmentId, input: {} });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(
          messages(msg("Could not start a fresh Home")),
          squashAtomCommandFailure(result),
          messages,
        );
      }
      return;
    }
    await navigateToThread(environmentId, result.value.threadId);
  };

  const turnOff = async () => {
    setPending(true);
    const result = await disable({ environmentId, input: {} });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(
        messages(msg("Could not turn off Home")),
        squashAtomCommandFailure(result),
        messages,
      );
    }
  };

  const editInstructions = async () => {
    const separator =
      homeWorkspaceRoot.includes("\\") && !homeWorkspaceRoot.includes("/") ? "\\" : "/";
    const result = await openInEditor(
      `${homeWorkspaceRoot.replace(/[\\/]+$/, "")}${separator}AGENTS.md`,
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(
        messages(msg("Could not open instructions")),
        squashAtomCommandFailure(result),
        messages,
      );
    }
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("home")}
        description={messages(HOME_DESCRIPTION)}
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigateToThread(environmentId, threadId)}
          >
            <T>Open Home</T>
          </Button>
        }
      />
      {modelLabel === null ? null : (
        <SettingsRow
          title={gt`Model`}
          control={<span className="text-sm text-muted-foreground">{modelLabel}</span>}
        />
      )}
      <SettingsRow
        title={gt`Start fresh`}
        description={gt`New Home thread. The current one stays as a normal thread.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => void runStartFresh()}
          >
            <T>Start fresh</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Instructions`}
        description={gt`AGENTS.md in the Home folder.`}
        control={
          <Button size="sm" variant="outline" onClick={() => void editInstructions()}>
            <T context="button, opens the Home instructions file in an editor">Edit</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Turn off`}
        description={gt`Home stops. Its threads stay.`}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={pending}
            onClick={() => void turnOff()}
          >
            <T context="button, turns off the Home agent">Turn off</T>
          </Button>
        }
      />
    </>
  );
}
