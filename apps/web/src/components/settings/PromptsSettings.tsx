import {
  applicableMessageClosings,
  defaultMessageClosing,
  EMPTY_PROMPT_LIBRARY,
  type EnvironmentId,
  type MessageClosing,
  type ProjectId,
  type SavedPrompt,
} from "@t3tools/contracts";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import type { EnvironmentPresentation } from "../../state/environments";
import { useCanEditPromptLibrary, useUpdatePromptLibrary } from "../../state/promptLibrary";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  MessageClosingDialog,
  type MessageClosingDraft,
  SavedPromptDialog,
  type SavedPromptDraft,
  useEnvironmentProjectChoices,
} from "../promptLibrary/PromptLibraryDialogs";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

export function PromptsSettings() {
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  if (environment?.connection.phase !== "connected") {
    return (
      <SettingsPageContainer>
        <SettingsSection {...setting("saved-prompts")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to manage its saved prompts and message closings.</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return <EnvironmentPromptLibrary key={environment.environmentId} environment={environment} />;
}

function EnvironmentPromptLibrary({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const query = useEnvironmentQuery(
    serverEnvironment.promptLibraryLive({ environmentId, input: {} }),
    useMessages(),
  );
  const library = query.data ?? EMPTY_PROMPT_LIBRARY;
  const canEdit = useCanEditPromptLibrary(environmentId);
  const [promptDraft, setPromptDraft] = useState<SavedPromptDraft | null>(null);
  const [closingDraft, setClosingDraft] = useState<MessageClosingDraft | null>(null);

  if (query.data === null && query.error !== null) {
    return (
      <SettingsPageContainer>
        <SettingsSection {...setting("saved-prompts")}>
          <SettingsRow
            title={query.error}
            description={
              <T>
                Update T3 Code on <Var>{environment.label}</Var> to save prompts and closings there.
              </T>
            }
            control={
              <Button size="xs" variant="outline" onClick={query.refresh}>
                <T>Retry</T>
              </Button>
            }
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("saved-prompts")}
        description={gt`Insert them with the Saved prompts button in the composer, by typing /, or from the command palette.`}
        headerAction={
          canEdit ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setPromptDraft({ name: "", text: "", scope: "profile" })}
            >
              <PlusIcon className="size-3" aria-hidden />
              <T>New prompt</T>
            </Button>
          ) : null
        }
      >
        {library.prompts.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>No saved prompts yet.</T>
          </p>
        ) : (
          library.prompts.map((prompt) => (
            <SavedPromptRow
              key={prompt.id}
              environmentId={environmentId}
              prompt={prompt}
              canEdit={canEdit}
              onEdit={() => setPromptDraft(prompt)}
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection
        {...setting("message-closings")}
        description={gt`Text added after a blank line at the end of the messages you send. A message starts with the most specific automatic closing: the project's, then this profile's, then a general one.`}
        headerAction={
          canEdit ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                setClosingDraft({ name: "", text: "", scope: { kind: "general" }, mode: "auto" })
              }
            >
              <PlusIcon className="size-3" aria-hidden />
              <T>New closing</T>
            </Button>
          ) : null
        }
      >
        {library.closings.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>No message closings yet.</T>
          </p>
        ) : (
          <>
            {library.closings.map((closing) => (
              <MessageClosingRow
                key={closing.id}
                environmentId={environmentId}
                closing={closing}
                canEdit={canEdit}
                onEdit={() => setClosingDraft(closing)}
              />
            ))}
            <ClosingResolutionRow environmentId={environmentId} closings={library.closings} />
          </>
        )}
      </SettingsSection>

      <SavedPromptDialog
        environmentId={environmentId}
        draft={promptDraft}
        onClose={() => setPromptDraft(null)}
      />
      <MessageClosingDialog
        environmentId={environmentId}
        draft={closingDraft}
        onClose={() => setClosingDraft(null)}
      />
    </SettingsPageContainer>
  );
}

function ItemActions({
  name,
  canEdit,
  onEdit,
  onDelete,
}: {
  readonly name: string;
  readonly canEdit: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  if (!canEdit) return null;
  return (
    <>
      <SharedTooltipTrigger
        label={gt`Edit`}
        render={
          <Button
            aria-label={gt`Edit ${{ name }}`}
            size="icon-sm"
            variant="ghost"
            onClick={onEdit}
          />
        }
      >
        <PencilIcon />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        label={gt`Delete`}
        render={
          <Button
            aria-label={gt`Delete ${{ name }}`}
            size="icon-sm"
            variant="ghost"
            onClick={onDelete}
          />
        }
      >
        <Trash2Icon />
      </SharedTooltipTrigger>
    </>
  );
}

async function confirmDelete(message: string) {
  return (
    (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message)
  );
}

function TextPreview({ text }: { readonly text: string }) {
  return <span className="line-clamp-2 whitespace-pre-line break-words">{text}</span>;
}

function SavedPromptRow({
  environmentId,
  prompt,
  canEdit,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly prompt: SavedPrompt;
  readonly canEdit: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const update = useUpdatePromptLibrary(environmentId);
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 truncate">{prompt.name}</span>
          <Badge size="sm" variant={prompt.scope === "all" ? "info" : "outline"}>
            {prompt.scope === "all" ? <T>All profiles</T> : <T>This profile</T>}
          </Badge>
        </span>
      }
      description={<TextPreview text={prompt.text} />}
      control={
        <div className="flex items-center gap-1">
          <ItemActions
            name={prompt.name}
            canEdit={canEdit}
            onEdit={onEdit}
            onDelete={async () => {
              const shared = prompt.scope === "all" ? `\n${gt`Every profile loses it.`}` : "";
              if (await confirmDelete(`${gt`Delete "${{ name: prompt.name }}"?`}${shared}`)) {
                void update({ _tag: "removePrompt", id: prompt.id });
              }
            }}
          />
        </div>
      }
    />
  );
}

function ClosingScopeBadge({
  environmentId,
  closing,
}: {
  readonly environmentId: EnvironmentId;
  readonly closing: MessageClosing;
}) {
  const projects = useEnvironmentProjectChoices(environmentId);
  const scope = closing.scope;
  if (scope.kind === "general") {
    return (
      <Badge size="sm" variant="info">
        <T>General</T>
      </Badge>
    );
  }
  if (scope.kind === "profile") {
    return (
      <Badge size="sm" variant="outline">
        <T>This profile</T>
      </Badge>
    );
  }
  const title = projects.find((project) => project.id === scope.projectId)?.title;
  return (
    <Badge size="sm" variant="outline">
      {title === undefined ? (
        <T>Removed project</T>
      ) : (
        <T>
          Project: <Var>{title}</Var>
        </T>
      )}
    </Badge>
  );
}

function MessageClosingRow({
  environmentId,
  closing,
  canEdit,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly closing: MessageClosing;
  readonly canEdit: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const update = useUpdatePromptLibrary(environmentId);
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 truncate">{closing.name}</span>
          <ClosingScopeBadge environmentId={environmentId} closing={closing} />
          <Badge size="sm" variant="secondary">
            {closing.mode === "auto" ? <T>Automatic</T> : <T>On request</T>}
          </Badge>
        </span>
      }
      description={<TextPreview text={closing.text} />}
      control={
        <div className="flex items-center gap-1">
          <Switch
            checked={closing.enabled}
            disabled={!canEdit}
            aria-label={gt`Turn on ${{ name: closing.name }}`}
            onCheckedChange={(enabled) =>
              void update({ _tag: "upsertClosing", closing: { ...closing, enabled } })
            }
          />
          <ItemActions
            name={closing.name}
            canEdit={canEdit}
            onEdit={onEdit}
            onDelete={async () => {
              const shared =
                closing.scope.kind === "general" ? `\n${gt`Every profile loses it.`}` : "";
              if (await confirmDelete(`${gt`Delete "${{ name: closing.name }}"?`}${shared}`)) {
                void update({ _tag: "removeClosing", id: closing.id });
              }
            }}
          />
        </div>
      }
    />
  );
}

function ClosingResolutionRow({
  environmentId,
  closings,
}: {
  readonly environmentId: EnvironmentId;
  readonly closings: ReadonlyArray<MessageClosing>;
}) {
  const gt = useGT();
  const projects = useEnvironmentProjectChoices(environmentId);
  const [chosenProjectId, setProjectId] = useState<ProjectId | null>(null);
  const projectId = chosenProjectId ?? projects[0]?.id ?? null;
  if (projectId === null) return null;
  const applicable = applicableMessageClosings(closings, projectId);
  const starting = defaultMessageClosing(applicable);
  const others = applicable.filter((closing) => closing !== starting);
  const projectTitle = projects.find((project) => project.id === projectId)?.title ?? "";
  return (
    <SettingsRow
      title={gt`Which closing does a message get?`}
      description={
        <span className="block space-y-0.5">
          <span className="block">
            {starting === null ? (
              <T>Messages start without a closing.</T>
            ) : (
              <T>
                Messages start with <Var>{starting.name}</Var>.
              </T>
            )}
          </span>
          {others.length > 0 ? (
            <span className="block">
              <T>
                Also available: <Var>{others.map((closing) => closing.name).join(", ")}</Var>
              </T>
            </span>
          ) : null}
        </span>
      }
      control={
        <Select
          value={projectId}
          onValueChange={(value) => {
            if (value !== null) setProjectId(value);
          }}
        >
          <SelectTrigger aria-label={gt`Project`} size="sm" className="max-w-52">
            <SelectValue>{projectTitle}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
