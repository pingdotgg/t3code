import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const MEMORY_NAME = /^[A-Za-z0-9._-]+\.md$/;

const withExtension = (name: string) => (name.endsWith(".md") ? name : `${name}.md`);

interface ProjectOption {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly label: string;
}

export function MemorySettingsPanel() {
  const gt = useGT();
  const { scope, groups } = useSettingsScope();
  const options: ProjectOption[] = groups.flatMap((group) => {
    const members = group.memberProjects;
    return members.map((member) => ({
      key: `${member.environmentId}:${member.id}`,
      environmentId: member.environmentId,
      projectId: member.id,
      label: members.length > 1 ? member.workspaceRoot : group.displayName,
    }));
  });
  const activeMember =
    scope.kind === "project" || scope.kind === "checkout" ? scope.members[0] : undefined;
  const activeKey =
    activeMember === undefined ? null : `${activeMember.environmentId}:${activeMember.id}`;
  const [picked, setPicked] = useState<string | null>(null);
  const selected =
    options.find((option) => option.key === (picked ?? activeKey)) ?? options[0] ?? null;

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="memory-project"
        title={gt`Project`}
        description={gt`Memory belongs to one project. Claude loads MEMORY.md at the start of every session in it and opens the other files when it needs them.`}
      >
        <SettingsRow
          title={gt`Project`}
          control={
            <Select
              value={selected?.key ?? ""}
              onValueChange={(value) => {
                if (value !== null) setPicked(value);
              }}
            >
              <SelectTrigger aria-label={gt`Project`} className="min-w-48" size="sm">
                <SelectValue>{selected?.label ?? gt`No projects`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>
      {selected === null ? null : (
        <MemorySections
          key={selected.key}
          environmentId={selected.environmentId}
          projectId={selected.projectId}
        />
      )}
    </SettingsPageContainer>
  );
}

interface Draft {
  readonly name: string;
  readonly content: string;
  readonly isNew: boolean;
}

function MemorySections({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const files = useEnvironmentQuery(
    projectEnvironment.memoryList({ environmentId, input: { projectId } }),
  );
  const notes = useEnvironmentQuery(
    projectEnvironment.claudeMemList({ environmentId, input: { projectId } }),
  );
  const canWrite = useAtomValue(projectEnvironment.memoryWrite.permissionAtom(environmentId));
  const read = useAtomCommand(projectEnvironment.memoryRead);
  const write = useAtomCommand(projectEnvironment.memoryWrite);
  const remove = useAtomCommand(projectEnvironment.memoryRemove);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const edit = async (name: string) => {
    const result = await read({ environmentId, input: { projectId, name } });
    if (result._tag === "Success") setDraft({ name, content: result.value.content, isNew: false });
  };
  const save = async () => {
    if (draft === null) return;
    setBusy(true);
    const name = withExtension(draft.name.trim());
    const result = await write({
      environmentId,
      input: { projectId, name, content: draft.content, createOnly: draft.isNew },
    });
    setBusy(false);
    if (result._tag === "Success") setDraft(null);
  };
  const drop = async (name: string) => {
    setConfirming(null);
    const result = await remove({ environmentId, input: { projectId, name } });
    if (result._tag === "Success" && draft !== null && withExtension(draft.name.trim()) === name) {
      setDraft(null);
    }
  };

  const fileList = files.data?.files ?? [];
  const noteList = notes.data?.observations ?? [];
  const draftName = draft === null ? "" : withExtension(draft.name.trim());
  const nameTaken =
    draft?.isNew === true &&
    fileList.some((file) => file.name.toLowerCase() === draftName.toLowerCase());
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

  return (
    <>
      <SettingsSection
        id="memory-files"
        title={gt`Claude memory files`}
        headerAction={
          canWrite ? (
            <Button
              size="compact"
              variant="outline"
              disabled={draft !== null}
              onClick={() => setDraft({ name: "", content: "", isNew: true })}
            >
              {gt`New file`}
            </Button>
          ) : null
        }
      >
        {files.error === null ? null : <SettingsRow title={files.error} />}
        {fileList.length === 0 && files.error === null && !files.isPending ? (
          <SettingsRow title={gt`No memory files yet`} />
        ) : null}
        {fileList.map((file) => (
          <SettingsRow
            key={file.name}
            title={file.name}
            description={`${dateFormat.format(file.modifiedAtMs)} · ${gt`${{ size: file.size }} bytes`}`}
            control={
              <div className="flex items-center gap-1.5">
                {confirming === file.name ? (
                  <>
                    <Button
                      size="compact"
                      variant="destructive"
                      onClick={() => void drop(file.name)}
                    >
                      {gt`Delete`}
                    </Button>
                    <Button size="compact" variant="outline" onClick={() => setConfirming(null)}>
                      {gt`Cancel`}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="compact"
                      variant="outline"
                      disabled={draft !== null}
                      onClick={() => void edit(file.name)}
                    >
                      {canWrite ? gt`Edit` : gt`View`}
                    </Button>
                    {canWrite ? (
                      <Button
                        size="compact"
                        variant="destructive-outline"
                        onClick={() => setConfirming(file.name)}
                      >
                        {gt`Delete`}
                      </Button>
                    ) : null}
                  </>
                )}
              </div>
            }
          />
        ))}
        {draft === null ? null : (
          <div className="space-y-2 px-4 py-3 sm:px-5">
            <Input
              aria-label={gt`File name`}
              placeholder={gt`notes.md`}
              value={draft.name}
              disabled={!draft.isNew}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            <Textarea
              aria-label={gt`File contents`}
              rows={12}
              readOnly={!canWrite}
              value={draft.content}
              onChange={(event) => setDraft({ ...draft, content: event.target.value })}
            />
            {nameTaken ? (
              <p className="text-destructive-foreground text-xs">
                {gt`A memory file with this name already exists.`}
              </p>
            ) : null}
            <div className="flex justify-end gap-1.5">
              <Button size="compact" variant="outline" onClick={() => setDraft(null)}>
                {canWrite ? gt`Cancel` : gt`Close`}
              </Button>
              {canWrite ? (
                <Button
                  size="compact"
                  disabled={busy || nameTaken || !MEMORY_NAME.test(draftName)}
                  onClick={() => void save()}
                >
                  {gt`Save`}
                </Button>
              ) : null}
            </div>
          </div>
        )}
      </SettingsSection>
      <SettingsSection
        id="claude-mem-notes"
        title={gt`claude-mem notes`}
        description={gt`Read-only. These notes come from claude-mem; edit them there.`}
      >
        {notes.error === null ? null : <SettingsRow title={notes.error} />}
        {noteList.length === 0 && notes.error === null && !notes.isPending ? (
          <SettingsRow title={gt`No claude-mem notes for this project`} />
        ) : null}
        {noteList.map((note) => (
          <SettingsRow
            key={note.id}
            title={note.title === "" ? gt`Untitled note` : note.title}
            description={`${note.type} · ${dateFormat.format(note.createdAtMs)}`}
          />
        ))}
      </SettingsSection>
    </>
  );
}
