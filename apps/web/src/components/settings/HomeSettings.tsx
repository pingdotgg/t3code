import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_HOME_ID,
  defaultHome,
  type EnvironmentId,
  type Home,
  type ModelSelection,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
} from "../../modelSelection";
import { deriveProviderInstanceEntries, providerInstanceEntriesFor } from "../../providerInstances";
import { useThreadShell } from "../../state/entities";
import {
  homeEnvironment,
  homeEnvironmentIdAtom,
  homeFolderByIdAtom,
  homesAtom,
} from "../../state/home";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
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

/** Settings page for Home and its groups. Only a server that offers Home can run it. */
export function HomeSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const environmentId = useAtomValue(homeEnvironmentIdAtom);
  const folders = useAtomValue(homeFolderByIdAtom);
  const homes = useAtomValue(homesAtom);
  if (environmentId === null || folders === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection title={gt("Home")}>
          <SettingsRow
            {...searchableSetting("home")}
            description={gt(
              "Home runs in the desktop app, or on a server started with Home turned on.",
            )}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  const groups = homes
    .filter((home) => home.id !== DEFAULT_HOME_ID)
    .toSorted((left, right) => left.name.localeCompare(right.name));
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt("Home")}>
        <HomeRows
          environmentId={environmentId}
          home={defaultHome(homes)}
          folder={folders[DEFAULT_HOME_ID]}
        />
      </SettingsSection>
      {groups.map((group) => (
        <SettingsSection key={group.id} title={group.name}>
          <HomeRows environmentId={environmentId} home={group} folder={folders[group.id]} />
        </SettingsSection>
      ))}
      <SettingsSection title={gt("New group")}>
        <NewGroupForm
          environmentId={environmentId}
          defaultHomeThreadId={defaultHome(homes).threadId}
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function reportHomeFailure(title: string, error: unknown) {
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : m(msg("An error occurred.")),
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

/** The model picker's choice for starting a Home, and the picker itself. */
function useHomeModelChoice(environmentId: EnvironmentId, preferred: ModelSelection | null) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const [picked, setPicked] = useState<ModelSelection | null>(null);

  const entries = providerInstanceEntriesFor(providers, settings, null);
  const usable = (instanceId: string) =>
    entries.some((entry) => entry.instanceId === instanceId && entry.enabled && entry.isAvailable);
  // Start from the preferred model, else the default for new threads, else the first usable provider.
  const fallbackEntry = entries.find((entry) => entry.enabled && entry.isAvailable);
  const fallbackModel = fallbackEntry
    ? resolveAppModelSelectionForInstance(fallbackEntry.instanceId, settings, providers, null)
    : null;
  const selection =
    picked ??
    (preferred && usable(preferred.instanceId)
      ? preferred
      : settings.defaultModelSelection && usable(settings.defaultModelSelection.instanceId)
        ? settings.defaultModelSelection
        : fallbackEntry && fallbackModel
          ? createModelSelection(fallbackEntry.instanceId, fallbackModel)
          : null);

  const picker =
    selection === null ? null : (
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
    );
  return { selection, picker };
}

function HomeRows(props: { environmentId: EnvironmentId; home: Home; folder: string | undefined }) {
  const { environmentId, home, folder } = props;
  return home.threadId === null ? (
    <HomeOffRows environmentId={environmentId} home={home} />
  ) : (
    <HomeOnRows
      environmentId={environmentId}
      home={home}
      threadId={home.threadId}
      folder={folder}
    />
  );
}

function RemoveGroupButton({ environmentId, home }: { environmentId: EnvironmentId; home: Home }) {
  const remove = useAtomCommand(homeEnvironment.remove, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const run = async () => {
    setPending(true);
    const result = await remove({ environmentId, input: { homeId: home.id } });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(m(msg("Could not remove group")), squashAtomCommandFailure(result));
    }
  };
  return (
    <Button size="sm" variant="destructive-outline" disabled={pending} onClick={() => void run()}>
      <T context="button, removes a Home group">Remove</T>
    </Button>
  );
}

function HomeOffRows({ environmentId, home }: { environmentId: EnvironmentId; home: Home }) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const enable = useAtomCommand(homeEnvironment.enable, { reportFailure: false });
  const navigateToThread = useNavigateToThread();
  const [pending, setPending] = useState(false);
  const { selection, picker } = useHomeModelChoice(environmentId, null);
  const isDefault = home.id === DEFAULT_HOME_ID;

  const turnOn = async () => {
    if (selection === null) return;
    setPending(true);
    const result = await enable({
      environmentId,
      input: { homeId: home.id, modelSelection: selection },
    });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(
          isDefault
            ? m(msg("Could not turn on Home"))
            : m(msg("Could not turn on {name}", { name: home.name })),
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    await navigateToThread(environmentId, result.value.threadId);
  };

  return (
    <SettingsRow
      {...(isDefault ? searchableSetting("home") : {})}
      title={gt("Off")}
      description={
        isDefault
          ? messages(HOME_DESCRIPTION)
          : gt(
              "Its folder and notes are kept. Turning it off lets go of the chats you added to it.",
            )
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {selection === null ? (
            <span className="text-sm text-muted-foreground">
              <T>No providers available.</T>
            </span>
          ) : (
            <>
              {picker}
              <Button size="sm" disabled={pending} onClick={() => void turnOn()}>
                {isDefault ? (
                  <T>Turn on Home</T>
                ) : (
                  <T context="button, turns on a Home group">Turn on</T>
                )}
              </Button>
            </>
          )}
          {isDefault ? null : <RemoveGroupButton environmentId={environmentId} home={home} />}
        </div>
      }
    />
  );
}

function HomeOnRows(props: {
  environmentId: EnvironmentId;
  home: Home;
  threadId: ThreadId;
  folder: string | undefined;
}) {
  const { environmentId, home, threadId, folder } = props;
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
  const isDefault = home.id === DEFAULT_HOME_ID;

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
    const result = await startFresh({ environmentId, input: { homeId: home.id } });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(
          isDefault
            ? m(msg("Could not start a fresh Home"))
            : m(msg("Could not start fresh in {name}", { name: home.name })),
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    await navigateToThread(environmentId, result.value.threadId);
  };

  const turnOff = async () => {
    setPending(true);
    const result = await disable({ environmentId, input: { homeId: home.id } });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(
        isDefault
          ? m(msg("Could not turn off Home"))
          : m(msg("Could not turn off {name}", { name: home.name })),
        squashAtomCommandFailure(result),
      );
    }
  };

  const editInstructions = async () => {
    if (folder === undefined) return;
    const separator = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
    const result = await openInEditor(`${folder.replace(/[\\/]+$/, "")}${separator}AGENTS.md`);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportHomeFailure(m(msg("Could not open instructions")), squashAtomCommandFailure(result));
    }
  };

  return (
    <>
      <SettingsRow
        {...(isDefault ? searchableSetting("home") : {})}
        title={gt("Coordinator chat")}
        description={
          isDefault ? messages(HOME_DESCRIPTION) : gt("Its own chat, notes and watched threads.")
        }
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigateToThread(environmentId, threadId)}
          >
            {isDefault ? <T>Open Home</T> : <T context="button, opens a Home group's chat">Open</T>}
          </Button>
        }
      />
      {modelLabel === null ? null : (
        <SettingsRow
          title={gt("Model")}
          control={<span className="text-sm text-muted-foreground">{modelLabel}</span>}
        />
      )}
      <SettingsRow
        title={gt("Start fresh")}
        description={
          isDefault
            ? gt("New Home thread. The current one stays as a normal thread.")
            : gt("New chat for this group. The current one stays as a normal thread.")
        }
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
      {folder === undefined ? null : (
        <SettingsRow
          title={gt("Instructions")}
          description={
            isDefault ? gt("AGENTS.md in the Home folder.") : gt("AGENTS.md in the group folder.")
          }
          control={
            <Button size="sm" variant="outline" onClick={() => void editInstructions()}>
              <T context="button, opens the Home instructions file in an editor">Edit</T>
            </Button>
          }
        />
      )}
      <SettingsRow
        title={gt("Turn off")}
        description={
          isDefault
            ? gt("Home stops. Its threads stay.")
            : gt("The group stops. Its threads, folder and notes stay.")
        }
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
      {isDefault ? null : (
        <SettingsRow
          title={gt("Remove group")}
          description={gt(
            "Forgets the group. Its threads and folder stay, so a new group with the same name finds its notes.",
          )}
          control={<RemoveGroupButton environmentId={environmentId} home={home} />}
        />
      )}
    </>
  );
}

function FormField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-sm font-medium text-foreground">
      {label}
      {children}
    </label>
  );
}

/** One small form: a name and what the group owns, then its coordinator chat starts. */
function NewGroupForm(props: {
  environmentId: EnvironmentId;
  defaultHomeThreadId: ThreadId | null;
}) {
  const { environmentId, defaultHomeThreadId } = props;
  const gt = useGT();
  const create = useAtomCommand(homeEnvironment.create, { reportFailure: false });
  const navigateToThread = useNavigateToThread();
  const defaultHomeThread = useThreadShell(
    defaultHomeThreadId === null ? null : scopeThreadRef(environmentId, defaultHomeThreadId),
  );
  const { selection, picker } = useHomeModelChoice(
    environmentId,
    defaultHomeThread?.modelSelection ?? null,
  );
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [pending, setPending] = useState(false);
  const trimmedName = name.trim();

  const submit = async () => {
    if (selection === null || trimmedName === "") return;
    setPending(true);
    const result = await create({
      environmentId,
      input: { name: trimmedName, instructions: instructions.trim(), modelSelection: selection },
    });
    setPending(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportHomeFailure(m(msg("Could not create group")), squashAtomCommandFailure(result));
      }
      return;
    }
    setName("");
    setInstructions("");
    await navigateToThread(environmentId, result.value.threadId);
  };

  return (
    <form
      className="grid gap-3 px-3 py-3.5 sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <FormField label={gt("Name")}>
        <Input
          value={name}
          maxLength={60}
          placeholder={gt("Automations")}
          onChange={(event) => setName(event.target.value)}
        />
      </FormField>
      <FormField label={gt("What does it own?")}>
        <Textarea
          value={instructions}
          rows={3}
          maxLength={4000}
          placeholder={gt("Scheduled tasks and the chats that run them.")}
          onChange={(event) => setInstructions(event.target.value)}
        />
      </FormField>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {picker}
        <Button
          type="submit"
          size="sm"
          disabled={pending || trimmedName === "" || selection === null}
        >
          <T context="button, creates a Home group">Create group</T>
        </Button>
      </div>
    </form>
  );
}
