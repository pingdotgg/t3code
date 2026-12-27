import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProfileMemoryAction,
  ProfileMemoryEntry,
  ProfileMutation,
  WorkspaceProfile,
} from "@t3tools/contracts/profiles";
import { useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProfiles } from "../sidebar/ProfileSwitcher";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsSection } from "./settingsLayout";
import { HermesArchive } from "./HermesArchive";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

export function ProfilesSettings() {
  const context = useOptionalSettingsScope();
  const section = useSearchableSetting()("workspace-profiles");
  const gt = useGT();
  if (!context || context.scope.kind === "project" || context.scope.kind === "checkout")
    return null;
  const targets = context.connectedEnvironments.filter(
    (entry) => !context.environment || entry.environmentId === context.environment.environmentId,
  );
  if (!targets.length) return null;
  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      description={gt`Profile preferences are stored on the server. Provider and terminal permissions are managed separately.`}
    >
      {targets.map((entry) => (
        <EnvironmentProfiles
          key={entry.environmentId}
          environmentId={entry.environmentId}
          label={settingsScopeEnvironmentLabel(entry, context.environments)}
        />
      ))}
    </SettingsSection>
  );
}

function EnvironmentProfiles({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { profiles, active, select, query } = useProfiles(environmentId);
  const writable = useAtomValue(serverEnvironment.mutateProfile.permissionAtom(environmentId));
  const mutate = useAtomCommand(serverEnvironment.mutateProfile, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  async function submit(input: ProfileMutation) {
    if (!writable || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await mutate({ environmentId, input });
      if (result._tag === "Failure") {
        setFailure(formatEnvironmentQueryError(result.cause, m));
        return;
      }
      if (input.action === "create") setName("");
      if (
        (input.action === "delete" || (input.action === "archive" && input.archived)) &&
        input.id === active?.id
      )
        select("default");
      if (input.action !== "bindProject") setEditing(null);
      setDeleting(null);
      query.refresh();
    } finally {
      setBusy(false);
    }
  }
  function move(index: number, target: number) {
    const ids = profiles.map((profile) => profile.id);
    const id = ids[index];
    if (!id || !ids[target]) return;
    ids.splice(index, 1);
    ids.splice(target, 0, id);
    void submit({ action: "reorder", ids });
  }
  return (
    <div className="space-y-3 px-3 py-3 text-sm sm:px-4">
      <div className="flex items-center justify-between">
        <strong>{label}</strong>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={busy || query.isPending}
          aria-label={gt`Refresh profiles`}
          onClick={query.refresh}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      {query.error || failure ? <p role="alert">{query.error ?? failure}</p> : null}
      {query.isSuccess && (
        <fieldset disabled={busy || query.isPending} className="min-w-0 space-y-3">
          {profiles.map((profile, index) => {
            const { id, archived } = profile;
            return (
              <div key={id} className="space-y-2 border-t pt-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {profile.icon} {profile.name}
                  </span>
                  {archived ? (
                    gt`Archived`
                  ) : active?.id === id ? (
                    gt`Active profile`
                  ) : (
                    <Button
                      size="compact"
                      variant="outline"
                      onClick={() => select(id)}
                    >{gt`Select`}</Button>
                  )}
                  {writable && (
                    <>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={index === 0}
                        aria-label={gt`Move up`}
                        onClick={() => move(index, index - 1)}
                      >
                        <ArrowUpIcon />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={index === profiles.length - 1}
                        aria-label={gt`Move down`}
                        onClick={() => move(index, index + 1)}
                      >
                        <ArrowDownIcon />
                      </Button>
                      <Button
                        size="compact"
                        variant="outline"
                        onClick={() => {
                          setEditing(editing === id ? null : id);
                          setDeleting(null);
                        }}
                      >
                        {editing === id ? gt`Cancel` : gt`Edit`}
                      </Button>
                    </>
                  )}
                </div>
                {writable && editing === id && (
                  <>
                    <ProfileForm key={profile.id} profile={profile} submit={submit} />
                    {!archived && profile.id.startsWith("hermes-") && (
                      <HermesArchive environmentId={environmentId} profileId={profile.id} />
                    )}
                    {profile.settings.memoryEnabled && !profile.archived && (
                      <MemoryPanel profile={profile} environmentId={environmentId} />
                    )}
                    <ProfileProjects
                      environmentId={environmentId}
                      profile={profile}
                      profiles={profiles}
                      submit={submit}
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="compact"
                        onClick={() => void submit({ action: "duplicate", id })}
                      >{gt`Duplicate`}</Button>
                      {id !== "default" && (
                        <>
                          <Button
                            variant="outline"
                            size="compact"
                            onClick={() =>
                              void submit({ action: "archive", id, archived: !archived })
                            }
                          >
                            {archived ? gt`Restore` : gt`Archive`}
                          </Button>
                          <Button
                            variant="ghost-destructive"
                            size="compact"
                            disabled={profile.projectIds.length > 0}
                            onClick={() => setDeleting(id)}
                          >{gt`Delete`}</Button>
                        </>
                      )}
                    </div>
                    {deleting === id && (
                      <div className="space-y-2">
                        <p>{gt`Delete this profile and its settings? Jobs, files, memory and chats will be kept.`}</p>
                        <div className="flex gap-2">
                          <Button
                            variant="outline"
                            size="compact"
                            onClick={() => setDeleting(null)}
                          >{gt`Cancel`}</Button>
                          <Button
                            variant="destructive"
                            size="compact"
                            onClick={() => void submit({ action: "delete", id })}
                          >{gt`Delete profile`}</Button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {writable && (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim()) void submit({ action: "create", name: name.trim() });
              }}
            >
              <Input
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
                aria-label={gt`Profile name`}
                placeholder={gt`Profile name`}
              />
              <Button type="submit" disabled={!name.trim()}>{gt`Create profile`}</Button>
            </form>
          )}
        </fieldset>
      )}
    </div>
  );
}

function ProfileProjects({
  environmentId,
  profile,
  profiles,
  submit,
}: {
  environmentId: EnvironmentId;
  profile: WorkspaceProfile;
  profiles: readonly WorkspaceProfile[];
  submit: (input: ProfileMutation) => Promise<void>;
}) {
  const gt = useGT();
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt == null,
  );
  const populated = new Set(
    useQuietThreadShells()
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => thread.projectId),
  );
  const owner = new Map(
    profiles.flatMap((item) => item.projectIds.map((id) => [id, item] as const)),
  );
  const [selection, setSelection] = useState<string | null>(null);
  const candidates = projects.filter(
    (project) =>
      !populated.has(project.id) && (owner.get(project.id)?.id ?? "default") !== profile.id,
  );
  const selected = candidates.find((project) => project.id === selection);
  return (
    <div className="space-y-2 py-2">
      <div>{gt`Projects`}</div>
      {projects
        .filter((project) => (owner.get(project.id)?.id ?? "default") === profile.id)
        .map((project) => (
          <div className="space-y-2 text-xs" key={project.id}>
            {project.title}
            {profile.settings.ultracode && !profile.archived && owner.has(project.id) && (
              <UltracodeLaunch
                environmentId={environmentId}
                projectId={project.id}
                profileId={profile.id}
              />
            )}
          </div>
        ))}
      {!profile.archived && (
        <>
          <p className="text-xs text-muted-foreground">{gt`Only projects without chats can move.`}</p>
          {candidates.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Select<string> value={selected?.id ?? null} onValueChange={setSelection}>
                <SelectTrigger size="sm" aria-label={gt`Project`}>
                  <SelectValue>{selected?.title ?? gt`Project`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {candidates.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title} · {owner.get(project.id)?.name ?? gt`Default`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button
                variant="outline"
                size="compact"
                disabled={!selected}
                onClick={() => {
                  if (selected)
                    void submit({ action: "bindProject", id: profile.id, projectId: selected.id });
                }}
              >{gt`Assign project`}</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function UltracodeLaunch({
  environmentId,
  projectId,
  profileId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  profileId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.startUltracode, { reportFailure: false });
  const [goal, setGoal] = useState("");
  const [key, setKey] = useState(randomUUID);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function launch() {
    if (!goal.trim() || busy) return;
    setBusy(true);
    try {
      const result = await start({
        environmentId,
        input: { projectId, profileId, goal: goal.trim(), requestId: key },
      });
      if (result._tag === "Failure") setStatus(formatEnvironmentQueryError(result.cause, m));
      else {
        setStatus(gt`Workflow started` + " · " + result.value.runId);
        setGoal("");
        setKey(randomUUID());
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2">
      <Textarea
        disabled={busy}
        maxLength={16000}
        value={goal}
        placeholder={gt`Task for the implementation and review agents`}
        onChange={(e) => {
          setGoal(e.target.value);
          setKey(randomUUID());
          setStatus("");
        }}
      />
      <Button
        size="compact"
        disabled={!goal.trim() || busy}
        onClick={() => void launch()}
      >{gt`Start Ultracode`}</Button>
      {status && (
        <p role="status" className="wrap-anywhere">
          {status}
        </p>
      )}
    </div>
  );
}

function MemoryPanel({
  profile,
  environmentId,
}: {
  profile: WorkspaceProfile;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const thread = useQuietThreadShells().find(
    (t) => t.environmentId === environmentId && profile.projectIds.includes(t.projectId),
  );
  return thread ? (
    <MemoryEditor key={thread.id} threadId={thread.id} environmentId={environmentId} />
  ) : (
    <p>{gt`Open a conversation in this profile to manage memory.`}</p>
  );
}

function MemoryEditor({
  threadId,
  environmentId,
}: {
  threadId: ProfileMemoryAction["threadId"];
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const send = useAtomCommand(serverEnvironment.profileMemory, { reportFailure: false });
  const [entries, setEntries] = useState<readonly ProfileMemoryEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [edit, setEdit] = useState<string | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function run(input: ProfileMemoryAction) {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await send({ environmentId, input });
      if (result._tag === "Failure") {
        setFailure(formatEnvironmentQueryError(result.cause, m));
        return;
      }
      setEntries(result.value);
      setEdit(null);
      setRemove(null);
      if (input.action !== "search") setDraft("");
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset disabled={busy} className="space-y-2 py-2">
      <legend>{gt`Profile memory`}</legend>
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        maxLength={4096}
        aria-label={gt`Memory text or search`}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          size="compact"
          disabled={!draft.trim()}
          onClick={() =>
            void run(
              edit
                ? { threadId, action: "edit", id: edit, text: draft }
                : { threadId, action: "add", text: draft },
            )
          }
        >
          {edit ? gt`Save` : gt`Add memory`}
        </Button>
        {edit ? (
          <Button
            variant="outline"
            size="compact"
            onClick={() => {
              setEdit(null);
              setDraft("");
            }}
          >{gt`Cancel`}</Button>
        ) : (
          <Button
            variant="outline"
            size="compact"
            onClick={() => void run({ threadId, action: "search", query: draft })}
          >{gt`Search memory`}</Button>
        )}
      </div>
      {failure && <p role="alert">{failure}</p>}
      {entries.map((entry) => (
        <div key={entry.id} className="space-y-1 border-t py-2">
          <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
          <p className="text-xs text-muted-foreground">
            {entry.createdAt} · {entry.sourceThreadId}
          </p>
          <Button
            size="compact"
            variant="ghost"
            onClick={() => {
              setEdit(entry.id);
              setDraft(entry.text);
              setRemove(null);
            }}
          >{gt`Edit`}</Button>
          <Button
            size="compact"
            variant="ghost"
            onClick={() =>
              remove === entry.id
                ? void run({ threadId, action: "delete", id: entry.id })
                : setRemove(entry.id)
            }
          >
            {remove === entry.id ? gt`Confirm deletion` : gt`Delete`}
          </Button>
        </div>
      ))}
    </fieldset>
  );
}

function ProfileForm({
  profile,
  submit,
}: {
  profile: WorkspaceProfile;
  submit: (input: ProfileMutation) => Promise<void>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(profile);
  return (
    <form
      className="space-y-3 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        const { id, name, description, icon, color, settings } = draft;
        void submit({
          action: "update",
          id,
          name: name.trim(),
          description,
          icon,
          color,
          settings,
        });
      }}
    >
      <div className="grid gap-2 sm:grid-cols-2">
        {(
          [
            ["name", gt`Profile name`],
            ["description", gt`Description`],
            ["icon", gt`Icon`],
            ["color", gt`Color`],
          ] as const
        ).map(([key, title]) => (
          <label key={key}>
            {title}
            <Input
              value={draft[key]}
              required={key === "name"}
              onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
            />
          </label>
        ))}
        {(
          [
            ["provider", gt`Provider`],
            ["model", gt`Model`],
          ] as const
        ).map(([key, title]) => (
          <label key={key}>
            {title}
            <Input
              value={draft.settings[key]}
              onChange={(event) =>
                setDraft({ ...draft, settings: { ...draft.settings, [key]: event.target.value } })
              }
            />
          </label>
        ))}
      </div>
      <label className="block">
        {gt`Instructions`}
        <Textarea
          value={draft.settings.instructions}
          onChange={(event) =>
            setDraft({
              ...draft,
              settings: { ...draft.settings, instructions: event.target.value },
            })
          }
        />
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.settings.memoryEnabled}
          onChange={(e) =>
            setDraft({ ...draft, settings: { ...draft.settings, memoryEnabled: e.target.checked } })
          }
        />
        {gt`Profile memory`}
      </label>
      {draft.settings.memoryEnabled && (
        <label className="block">
          {gt`Memory token budget`}
          <Input
            type="number"
            required
            min={1}
            max={8192}
            value={draft.settings.memoryTokenBudget ?? 1024}
            onChange={(e) =>
              setDraft({
                ...draft,
                settings: { ...draft.settings, memoryTokenBudget: Number(e.target.value) },
              })
            }
          />
        </label>
      )}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.settings.obsidianEnabled ?? false}
          onChange={(e) =>
            setDraft({
              ...draft,
              settings: { ...draft.settings, obsidianEnabled: e.target.checked },
            })
          }
        />
        {gt`Write conversation notes to the server Obsidian vault`}
      </label>
      <p className="text-xs text-muted-foreground">{gt`Notes may contain personal information. Review them before syncing.`}</p>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.settings.autoCompact}
          onChange={(e) =>
            setDraft({ ...draft, settings: { ...draft.settings, autoCompact: e.target.checked } })
          }
        />
        {gt`Automatic context compaction`}
      </label>
      <div className="grid gap-2 sm:grid-cols-2">
        {(
          [
            ["concurrency", gt`Concurrent turns`, 64],
            ["compactAt", gt`Active token threshold`, 10000000],
            ["keepRecent", gt`Recent tokens target`, 10000000],
            ["summaryTokens", gt`Summary tokens target`, 10000000],
          ] as const
        ).map(([key, title, max]) => (
          <label key={key}>
            {title}
            <Input
              type="number"
              required
              min={1}
              max={max}
              value={draft.settings[key]}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  settings: { ...draft.settings, [key]: Number(e.target.value) },
                })
              }
            />
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{gt`Claude and Codex control the actual summary and retained history. Other providers skip automatic profile compaction.`}</p>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={draft.settings.ultracode}
          onChange={(e) =>
            setDraft({ ...draft, settings: { ...draft.settings, ultracode: e.target.checked } })
          }
        />
        {gt`Ultracode`}
      </label>
      {draft.settings.ultracode && (
        <>
          <p className="text-xs text-muted-foreground">{gt`Enable Workflows in Labs. Save, then start a task under a linked project. Each review uses a new agent and may incur charges.`}</p>
          {(
            [
              ["reviewerProvider", gt`Reviewer provider instance ID`],
              ["reviewerModel", gt`Reviewer model`],
            ] as const
          ).map(([key, title]) => (
            <label key={key}>
              {title}
              <Input
                value={draft.settings[key] ?? ""}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    settings: { ...draft.settings, [key]: e.target.value.trim() },
                  })
                }
              />
            </label>
          ))}
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.settings.ultracodeWorktree ?? false}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  settings: { ...draft.settings, ultracodeWorktree: event.target.checked },
                })
              }
            />
            {gt`Run and review in a new Git worktree from HEAD`}
          </label>
          <p className="text-xs text-muted-foreground">{gt`Leave budgets blank for no limit. Checks run between turns. A turn may exceed the budget. Missing usage or required pricing stops the next turn.`}</p>
          {(
            [
              ["tokenBudget", gt`Token budget per run`, 1, 1_000_000_000],
              ["costBudgetUsd", gt`Estimated cost budget per run (USD)`, 0.000001, 1_000_000],
            ] as const
          ).map(([key, title, min, max]) => (
            <label key={key}>
              {title}
              <Input
                type="number"
                min={min}
                max={max}
                step={min}
                value={draft.settings[key] ?? ""}
                onChange={(event) => {
                  const settings = { ...draft.settings };
                  if (event.target.value === "") delete settings[key];
                  else settings[key] = event.target.valueAsNumber;
                  setDraft({ ...draft, settings });
                }}
              />
            </label>
          ))}
          <label>
            {gt`Maximum repair attempts`}
            <Input
              type="number"
              required
              min={0}
              max={3}
              value={draft.settings.reviewRetries ?? 1}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  settings: { ...draft.settings, reviewRetries: Number(e.target.value) },
                })
              }
            />
          </label>
        </>
      )}
      <Button
        type="submit"
        disabled={
          !draft.name.trim() ||
          (draft.settings.ultracode &&
            !!draft.settings.reviewerProvider !== !!draft.settings.reviewerModel)
        }
      >{gt`Save`}</Button>
    </form>
  );
}
