import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { environmentThreadShells } from "../../state/threads";
import { readLinkedThreadOpen } from "../../state/linkedThreadView";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
} from "../ui/dialog";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  coordinatorChoices,
  coordinatorChoiceLabel,
  workerIdentity,
  workerOverviewKey,
  supportsProjectCoordinator,
  coordinatorForm,
  createProjectWorkers,
  coordinatorThreshold,
  createProjectOverview,
  memoryFiles,
  memoryLocation,
  readProjectWorkerTarget,
  workerGroups,
} from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { ensureLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import {
  readThreadShell,
  useDestinationThreadShells,
  useQuietThreadShell,
} from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { projectEnvironment } from "../../state/projects";
import { buildThreadRouteParams } from "../../threadRoutes";
import { textDirection } from "~/textDirection";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ProjectOverview({ member }: { member: SidebarProjectGroupMember }) {
  const gt = useGT();
  const navigate = useNavigate();
  const ref = { environmentId: member.environmentId, projectId: member.id };
  const [overview] = useState(() =>
    createProjectOverview(appAtomRegistry, projectEnvironment, ref),
  );
  const { busy, saving, error, file, draft } = useAtomValue(overview.state);
  const canEdit = useAtomValue(projectEnvironment.writeMemory.permissionAtom(member.environmentId));
  const current = member.coordinator;
  const configured = useQuietThreadShell(
    current ? scopeThreadRef(member.environmentId, current.threadId) : null,
  );
  const choices = coordinatorChoices(ref, useDestinationThreadShells(true), "", configured);
  const [form, setForm] = useState(() => coordinatorForm(current));
  if (form.source !== JSON.stringify(current)) setForm(coordinatorForm(current));
  const { threshold, expiry, selected } = form;
  const selectedThread = choices.find((thread) => thread.id === selected);
  const [topic, setTopic] = useState("");
  const tokenThreshold = coordinatorThreshold(threshold);
  const dirty = file !== null && draft !== file.content;
  const openThread = (threadId: ThreadId, environmentId?: EnvironmentId) => {
    const target = scopeThreadRef(environmentId ?? member.environmentId, threadId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        resolveThreadOpenRoute(target, readThreadShell(target), false),
      ),
    });
  };
  return (
    <SettingsSection title={gt`Project overview`}>
      <SettingsRow
        title={gt`Project coordinator`}
        description={`${member.environmentLabel ?? member.environmentId} · ${member.workspaceRoot}`}
        control={
          <Select
            value={selected ?? null}
            disabled={busy || !canEdit || !choices.length}
            onValueChange={(value) =>
              setForm({ ...form, selected: choices.find((thread) => thread.id === value)?.id })
            }
          >
            <SelectTrigger size="sm" aria-label={gt`Project coordinator`}>
              <SelectValue>
                {selectedThread
                  ? coordinatorChoiceLabel(selectedThread)
                  : (selected ?? gt`Choose a thread`)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {choices.map((thread) => (
                <SelectItem key={thread.id} value={thread.id}>
                  {coordinatorChoiceLabel(thread)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {!choices.length && !current ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">{gt`Start a conversation in this project, then link it here.`}</p>
      ) : null}
      {selected || current ? (
        <>
          <SettingsRow
            title={gt`Rollover threshold (tokens)`}
            description={gt`Start a fresh provider session on the next safe turn. The conversation stays here.`}
            control={
              <Input
                size="sm"
                type="number"
                min={1}
                aria-invalid={tokenThreshold === null}
                aria-label={gt`Rollover threshold (tokens)`}
                value={threshold}
                disabled={busy || !canEdit}
                onChange={(event) => setForm({ ...form, threshold: event.target.value })}
              />
            }
          />
          <SettingsRow
            title={gt`Also roll over when the prompt cache expires`}
            control={
              <Switch
                aria-label={gt`Also roll over when the prompt cache expires`}
                disabled={busy || !canEdit}
                checked={expiry}
                onCheckedChange={(expiry) => setForm({ ...form, expiry })}
              />
            }
          />
          <div className="flex flex-wrap gap-2 px-4 py-3">
            {current ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => openThread(current.threadId)}
              >{gt`Open coordinator`}</Button>
            ) : null}
            {current ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || dirty || !canEdit}
                onClick={() => void overview.configure(null)}
              >{gt`Unlink`}</Button>
            ) : null}
            <Button
              size="sm"
              disabled={
                !selected ||
                dirty ||
                busy ||
                !canEdit ||
                !tokenThreshold ||
                (current?.threadId === selected &&
                  current?.tokenThreshold === tokenThreshold &&
                  current?.rolloverOnCacheExpiry === expiry)
              }
              onClick={() =>
                selected &&
                tokenThreshold &&
                void overview.configure({
                  threadId: selected,
                  tokenThreshold,
                  rolloverOnCacheExpiry: expiry,
                })
              }
            >{gt`Save coordinator`}</Button>
          </div>
        </>
      ) : null}
      {current ? <ProjectWorkers key={workerOverviewKey(member)} member={member} /> : null}
      <div className="space-y-3 px-4 py-3 text-sm">
        <h3 className="font-medium">{gt`Shared project memory`}</h3>
        <p className="text-muted-foreground">{gt`The coordinator and its workers receive standing instructions and the first 200 lines or 16 KiB of MEMORY.md. Topics load on demand.`}</p>
        <div className="flex flex-wrap gap-2">
          {memoryFiles(file).map((name) => (
            <Button
              key={name}
              size="sm"
              variant={name === file?.name ? "secondary" : "outline"}
              disabled={busy || dirty}
              onClick={() => void overview.open(name)}
            >
              {name === "INSTRUCTIONS.md" ? gt`Standing instructions` : name}
            </Button>
          ))}
        </div>
        {canEdit ? (
          <div className="flex items-center gap-2">
            <Input
              dir="ltr"
              size="sm"
              placeholder="decisions.md"
              aria-label={gt`Topic filename`}
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || dirty || !topic.trim()}
              onClick={() => void overview.open(topic.trim())}
            >{gt`Open or create topic`}</Button>
          </div>
        ) : null}
        {file ? (
          <>
            <label className="block space-y-2">
              <span>{file.name}</span>
              <Textarea
                rows={10}
                readOnly={file.truncated || !canEdit || (busy && !saving)}
                value={draft}
                onChange={(event) => overview.edit(event.target.value)}
              />
            </label>
            {file.truncated ? (
              <p role="status">
                {gt`This preview is read-only. Shorten MEMORY.md on disk to 200 lines and 16 KiB or less, then reload.`}
              </p>
            ) : null}
            {file.storagePath ? (
              <code dir="ltr" className="block select-text break-all text-xs text-muted-foreground">
                {memoryLocation(file, member.environmentLabel ?? member.environmentId)}
              </code>
            ) : null}
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => (dirty ? overview.discard() : void overview.open(file.name))}
              >
                {dirty ? gt`Discard changes` : gt`Reload`}
              </Button>
              <Button
                size="sm"
                disabled={file.truncated || busy || !dirty || !canEdit}
                onClick={() => void overview.save()}
              >{gt`Save`}</Button>
            </div>
          </>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="select-text wrap-anywhere px-4 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function CoordinatorOverviewDialog({ member }: { member: EnvironmentProject }) {
  const gt = useGT();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(member.environmentId),
    supportsProjectCoordinator,
  );
  if (!supported) return null;
  return (
    <Dialog>
      <DialogTrigger
        render={<Button size="xs" variant="outline" />}
      >{gt`Project overview`}</DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Project overview`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <ProjectWorkers key={workerOverviewKey(member)} member={member} inDialog />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
function ProjectWorkers({
  member,
  inDialog = false,
}: {
  member: EnvironmentProject;
  inDialog?: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const openThread = async (row: Parameters<typeof readProjectWorkerTarget>[1]) => {
    const destination = await readProjectWorkerTarget(
      member.environmentId,
      row,
      appAtomRegistry.get(environmentPresentations.presentationsAtom),
      appAtomRegistry,
      peerLinkEnvironment,
    );
    const target = scopeThreadRef(destination.environmentId, destination.threadId);
    if (
      destination.kind === "linked" &&
      (await readLinkedThreadOpen(destination.viaEnvironmentId, destination.environmentId)) ===
        "linked"
    ) {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams({
          viaEnvironmentId: destination.viaEnvironmentId,
          ...target,
        }),
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        resolveThreadOpenRoute(target, readThreadShell(target), false),
      ),
    });
  };

  const [overview] = useState(() =>
    createProjectWorkers(
      appAtomRegistry,
      projectEnvironment.workers,
      environmentThreadShells.threadShellsAtom,
      member,
    ),
  );
  const canEdit = useAtomValue(projectEnvironment.writeMemory.permissionAtom(member.environmentId));
  const { busy, error, workers, nextCursor, candidates } = useAtomValue(overview.state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to project overview store changes while mounted
  useEffect(overview.watch, [overview]);
  return (
    <div className={inDialog ? "space-y-3 text-sm" : "space-y-3 px-4 py-3 text-sm"}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-medium">{gt`Workers`}</h3>
        {canEdit ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void overview.showCandidates(!candidates)}
          >
            {candidates ? gt`Cancel` : gt`Link existing thread`}
          </Button>
        ) : null}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void overview.refresh()}>
          {gt`Refresh`}
        </Button>
      </div>
      {workers
        ? workerGroups(workers, candidates).map(({ state, label, rows }) => (
            <section key={state} className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">
                {m(label)} · {rows.length}
              </h4>
              {rows.map((row) => (
                <div
                  key={`${row.environmentId}:${row.threadId}`}
                  className="flex items-start justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5"
                >
                  <div className="min-w-0 space-y-1">
                    <InlineButton
                      dir={textDirection(row.title)}
                      className="[--inline-button-text-align:left] [--inline-button-white-space:normal]"
                      onClick={() => void openThread(row)}
                    >
                      {row.title}
                    </InlineButton>
                    <p dir="ltr" className="break-all text-xs text-muted-foreground">
                      {workerIdentity(row, member)}
                    </p>
                    <p
                      dir={textDirection(row.summary)}
                      className="break-words text-muted-foreground"
                    >
                      {row.summary}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-2">
                    {canEdit ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void overview.setLinked(projectEnvironment.update, row, candidates)
                        }
                      >
                        {candidates ? gt`Link worker` : gt`Unlink worker`}
                      </Button>
                    ) : null}
                    {row.pullRequest ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void ensureLocalApi().shell.openExternal(row.pullRequest!)}
                      >{gt`Pull request`}</Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </section>
          ))
        : null}
      {nextCursor ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void overview.refresh(true)}
        >{gt`Load more`}</Button>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
