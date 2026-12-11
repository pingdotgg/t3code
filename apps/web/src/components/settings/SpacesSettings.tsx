import type { ModelSelection, Space } from "@t3tools/contracts";
import { setSpaceProjectMembership, updateSpace } from "@t3tools/client-runtime/state/spaces";
import { createModelSelection } from "@t3tools/shared/model";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import {
  usePrimarySettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
} from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { randomUUID } from "../../lib/utils";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";

export function SpacesSettings() {
  const available = usePrimarySettingsAvailable();
  const spaces = usePrimarySettings((settings) => settings.spaces);
  const updateSettings = useUpdatePrimarySettings();
  // A blur and a click can both save before the server echoes the first; chain them so neither is lost.
  const pending = useRef<{ base: ReadonlyArray<Space>; next: ReadonlyArray<Space> } | null>(null);
  const save = (change: (current: ReadonlyArray<Space>) => ReadonlyArray<Space>) => {
    const current = pending.current?.base === spaces ? pending.current.next : spaces;
    const next = change(current);
    pending.current = { base: spaces, next };
    updateSettings({ spaces: [...next] });
  };
  if (!available) return null;
  return (
    <>
      <SettingsSection
        title="Spaces"
        headerAction={
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              save((current) => [
                ...current,
                {
                  id: randomUUID(),
                  name: `Space ${current.length + 1}`,
                  projectIds: [],
                  defaultModelSelection: null,
                  instructions: "",
                },
              ])
            }
          >
            <PlusIcon />
            New space
          </Button>
        }
      >
        <SettingsRow
          title="Group projects into spaces"
          description="Make spaces like School, Coding or Personal. Each sets the model for new threads and the instructions its agents get. Pick one from the sidebar's project filter to see its threads."
        />
      </SettingsSection>
      {spaces.map((space) => (
        <SpaceEditor
          key={space.id}
          space={space}
          spaces={spaces}
          onChange={(patch) => save((current) => updateSpace(current, space.id, patch))}
          onMembershipChange={(projectId, member) =>
            save((current) => setSpaceProjectMembership(current, space.id, projectId, member))
          }
          onDelete={() => save((current) => current.filter((entry) => entry.id !== space.id))}
        />
      ))}
    </>
  );
}

function SpaceEditor(props: {
  space: Space;
  spaces: ReadonlyArray<Space>;
  onChange: (patch: Partial<Omit<Space, "id">>) => void;
  onMembershipChange: (projectId: Space["projectIds"][number], member: boolean) => void;
  onDelete: () => void;
}) {
  const { space } = props;
  const [name, setName] = useState(space.name);
  const [instructions, setInstructions] = useState(space.instructions);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const settings = usePrimarySettings();
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (primaryEnvironmentId === null
      ? undefined
      : providersByEnvironment.get(primaryEnvironmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const projects = useProjects().filter(
    (project) => project.environmentId === primaryEnvironmentId && !project.archivedAt,
  );
  const selection = resolveDefaultProviderModelSelection(
    providers,
    space.defaultModelSelection ?? settings.defaultModelSelection,
  );
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const setModel = (value: ModelSelection | null) =>
    props.onChange({ defaultModelSelection: value });
  const otherSpaceName = (projectId: Space["projectIds"][number]) =>
    props.spaces.find((entry) => entry.id !== space.id && entry.projectIds.includes(projectId))
      ?.name;

  return (
    <SettingsSection
      title={space.name}
      headerAction={
        <Button variant="ghost" size="xs" onClick={props.onDelete}>
          <Trash2Icon />
          Delete
        </Button>
      }
    >
      <SettingsRow
        title="Name"
        control={
          <Input
            aria-label="Space name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => {
              const trimmed = name.trim();
              if (trimmed === "") setName(space.name);
              else if (trimmed !== space.name) props.onChange({ name: trimmed });
            }}
          />
        }
      />
      <SettingsRow
        title="Projects"
        description={
          projects.length === 0
            ? "Add a project first, then choose it here."
            : "Checking a project moves it out of any other space."
        }
      >
        <div className="flex flex-col gap-1.5 pt-2">
          {projects.map((project) => {
            const elsewhere = otherSpaceName(project.id);
            return (
              <label key={project.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={space.projectIds.includes(project.id)}
                  onCheckedChange={(checked) => props.onMembershipChange(project.id, checked)}
                />
                <span className="truncate">{project.isScratch ? "No project" : project.title}</span>
                {elsewhere ? (
                  <span className="text-xs text-muted-foreground">in {elsewhere}</span>
                ) : null}
              </label>
            );
          })}
        </div>
      </SettingsRow>
      <SettingsRow
        title="Model"
        description="Model for new threads in this space. A project's own default still wins."
        resetAction={
          space.defaultModelSelection !== null ? (
            <SettingResetButton label="space model" onClick={() => setModel(null)} />
          ) : null
        }
        control={
          selection ? (
            <ProviderModelPicker
              environmentId={primaryEnvironmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              {...(space.defaultModelSelection === null
                ? { triggerLabel: "Environment default" }
                : {})}
              onInstanceModelChange={(instanceId, model) =>
                setModel(createModelSelection(instanceId, model))
              }
            />
          ) : (
            <span className="text-sm text-muted-foreground">No providers available</span>
          )
        }
      />
      <SettingsRow
        title="Instructions"
        description="Sent to the agent at the start of each conversation in this space, for example “Explain each step; don't just give answers.”"
      >
        <div className="pt-2">
          <Textarea
            aria-label={`${space.name} instructions`}
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            onBlur={() => {
              if (instructions.trim() !== space.instructions)
                props.onChange({ instructions: instructions.trim() });
            }}
          />
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
