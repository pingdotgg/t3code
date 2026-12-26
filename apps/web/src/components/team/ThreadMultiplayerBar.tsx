import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadShareMode } from "@t3tools/contracts/teamMesh";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, Var } from "gt-react";
import { GlobeIcon, LockIcon, MessageSquareTextIcon, SendIcon, UsersIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { companyBrainEnvironment } from "~/state/companyBrain";
import { teamMeshEnvironment } from "~/state/teamMesh";
import { useAtomCommand } from "~/state/use-atom-command";
import { m } from "~/t4/messages";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { memberFromRecord, MEMBERS_COLLECTION } from "../companyHub/companyPeople.logic";
import { CompanyBrainCollectionId } from "@t3tools/contracts/companyBrain";

function useOptionalCompanyMembers(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const listing = useAtomValue(
    companyBrainEnvironment.records({
      environmentId,
      input: {
        projectId: (projectId ?? "") as ProjectId,
        collection: CompanyBrainCollectionId.make(MEMBERS_COLLECTION),
      },
    }),
  );
  if (projectId === null) return [];
  return (AsyncResult.getOrElse(listing, () => null)?.records ?? []).map(memberFromRecord);
}

/**
 * Compact multiplayer controls inside a thread header: live presence avatars, share mode toggle
 * (Private / Shared / Team), human-only Team Notes, and "Send thread to @teammate".
 */
export function ThreadMultiplayerBar(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
}) {
  const presenceResult = useAtomValue(
    teamMeshEnvironment.presence({
      environmentId: props.environmentId,
      input: {},
    }),
  );
  const sharingAtom = teamMeshEnvironment.threadSharing({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const notesAtom = teamMeshEnvironment.threadNotes({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const sharingResult = useAtomValue(sharingAtom);
  const notesResult = useAtomValue(notesAtom);
  const refreshSharing = useAtomRefresh(sharingAtom);
  const refreshNotes = useAtomRefresh(notesAtom);
  const updatePresence = useAtomCommand(teamMeshEnvironment.updatePresence, {
    label: "update thread presence",
  });
  const [shareOpen, setShareOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes this viewer's active thread with the server's ephemeral presence hub.
  useEffect(() => {
    void updatePresence({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, typing: false },
    });
    return () => {
      void updatePresence({
        environmentId: props.environmentId,
        input: { threadId: null, typing: false },
      });
    };
  }, [props.environmentId, props.threadId, updatePresence]);

  const viewers = AsyncResult.getOrElse(presenceResult, () => null)?.byThread[props.threadId] ?? [];
  const sharing = AsyncResult.getOrElse(sharingResult, () => null);
  const notes = AsyncResult.getOrElse(notesResult, () => null)?.notes ?? [];
  const mode = sharing?.mode ?? "private";

  return (
    <div className="flex items-center gap-1">
      {viewers.length > 1 ? (
        <div
          className="hidden items-center gap-1 rounded-md border border-border/60 bg-background/70 px-1.5 py-0.5 text-xs text-muted-foreground sm:flex"
          aria-label={viewers.map((v) => v.name).join(", ")}
        >
          <UsersIcon className="size-3" aria-hidden />
          <span>{viewers.length}</span>
        </div>
      ) : null}

      <Button
        size="xs"
        variant={mode === "private" ? "ghost" : "secondary"}
        aria-label={gt`Thread sharing`}
        onClick={() => setShareOpen(true)}
      >
        {mode === "team" ? (
          <GlobeIcon aria-hidden />
        ) : mode === "shared" ? (
          <UsersIcon aria-hidden />
        ) : (
          <LockIcon aria-hidden />
        )}
        <span className="hidden md:inline">
          {mode === "team" ? <T>Team</T> : mode === "shared" ? <T>Shared</T> : <T>Private</T>}
        </span>
      </Button>

      <Button
        size="xs"
        variant="ghost"
        aria-label={gt`Team notes`}
        onClick={() => setNotesOpen(true)}
      >
        <MessageSquareTextIcon aria-hidden />
        {notes.length > 0 ? <Badge variant="secondary">{notes.length}</Badge> : null}
      </Button>

      <Button
        size="xs"
        variant="ghost"
        aria-label={gt`Send thread to teammate`}
        onClick={() => setSendOpen(true)}
      >
        <SendIcon aria-hidden />
      </Button>

      {shareOpen ? (
        <ThreadShareDialog
          environmentId={props.environmentId}
          projectId={props.projectId}
          threadId={props.threadId}
          initialMode={mode}
          initialCollaborators={sharing?.collaboratorMemberIds ?? []}
          onClose={() => {
            refreshSharing();
            setShareOpen(false);
          }}
        />
      ) : null}

      {notesOpen ? (
        <ThreadNotesDialog
          environmentId={props.environmentId}
          threadId={props.threadId}
          onAdded={refreshNotes}
          onClose={() => {
            refreshNotes();
            setNotesOpen(false);
          }}
        />
      ) : null}

      {sendOpen ? (
        <SendThreadDialog
          environmentId={props.environmentId}
          projectId={props.projectId}
          threadId={props.threadId}
          onClose={() => setSendOpen(false)}
        />
      ) : null}
    </div>
  );
}

function ThreadShareDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly initialMode: ThreadShareMode;
  readonly initialCollaborators: ReadonlyArray<string>;
  readonly onClose: () => void;
}) {
  const members = useOptionalCompanyMembers(props.environmentId, props.projectId);
  const setSharing = useAtomCommand(teamMeshEnvironment.setThreadSharing, {
    label: "update thread sharing",
  });
  const [mode, setMode] = useState<ThreadShareMode>(props.initialMode);
  const [collaborators, setCollaborators] = useState<ReadonlyArray<string>>(
    props.initialCollaborators,
  );
  const [saving, setSaving] = useState(false);

  const toggleMember = (memberId: string) => {
    setCollaborators((current) =>
      current.includes(memberId) ? current.filter((id) => id !== memberId) : [...current, memberId],
    );
  };

  const save = async () => {
    setSaving(true);
    const res = await setSharing({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        mode,
        collaboratorMemberIds: [...collaborators],
      },
    });
    setSaving(false);
    if (res._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not update thread sharing")),
          description: String(squashAtomCommandFailure(res)),
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("Thread sharing updated")),
        description:
          mode === "team"
            ? m(msg("Anyone on the team can now co-prompt and approve actions in this thread."))
            : mode === "shared"
              ? m(msg("Selected teammates can now co-prompt this thread."))
              : m(msg("Only you and admins can send prompts in this thread.")),
      }),
    );
    props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Multiplayer thread access</T>
          </DialogTitle>
          <DialogDescription>
            <T>Let teammates co-prompt the same agent, steer runs, and answer approvals live.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <ToggleGroup
              className="w-full *:flex-1"
              value={[mode]}
              onValueChange={(next) => {
                const v = next[0];
                if (v === "private" || v === "shared" || v === "team") setMode(v);
              }}
            >
              <Toggle value="private">
                <T>Private</T>
              </Toggle>
              <Toggle value="shared">
                <T>Selected</T>
              </Toggle>
              <Toggle value="team">
                <T>Whole team</T>
              </Toggle>
            </ToggleGroup>

            {mode === "shared" && members.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Collaborators</T>
                </Label>
                <div className="flex flex-wrap gap-1.5">
                  {members.map((member) => {
                    const active = collaborators.includes(member.recordId);
                    return (
                      <Button
                        key={member.recordId}
                        size="xs"
                        type="button"
                        variant={active ? "default" : "outline"}
                        onClick={() => toggleMember(member.recordId)}
                      >
                        {member.name}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T context="verb">Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? <T>Saving…</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ThreadNotesDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onAdded: () => void;
  readonly onClose: () => void;
}) {
  const notesAtom = teamMeshEnvironment.threadNotes({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const notesResult = useAtomValue(notesAtom);
  const refreshNotes = useAtomRefresh(notesAtom);
  const addNote = useAtomCommand(teamMeshEnvironment.addThreadNote, {
    label: "add team note",
  });
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const gt = useGT();

  const notes = AsyncResult.getOrElse(notesResult, () => null)?.notes ?? [];

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (body.trim() === "" || saving) return;
    setSaving(true);
    const res = await addNote({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, body: body.trim() },
    });
    setSaving(false);
    if (res._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not add team note")),
          description: String(squashAtomCommandFailure(res)),
        }),
      );
      return;
    }
    setBody("");
    refreshNotes();
    props.onAdded();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Team notes</T>
          </DialogTitle>
          <DialogDescription>
            <T>Human-only discussion beside this thread. Notes do not wake or prompt the agent.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {notes.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No team notes on this thread yet.</T>
              </p>
            ) : (
              <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
                {notes.map((note) => (
                  <div
                    key={note.id}
                    className="flex flex-col gap-0.5 rounded-md border border-border/60 bg-background/70 px-3 py-2 text-xs"
                  >
                    <span className="font-medium">{note.authorName}</span>
                    <p className="whitespace-pre-wrap text-foreground">{note.body}</p>
                  </div>
                ))}
              </div>
            )}
            <form onSubmit={(event) => void submit(event)} className="flex gap-2">
              <Input
                placeholder={gt`Leave a note for teammates…`}
                value={body}
                onChange={(event) => setBody(event.target.value)}
              />
              <Button size="sm" type="submit" disabled={body.trim() === "" || saving}>
                <T>Post</T>
              </Button>
            </form>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T>Close</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SendThreadDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
}) {
  const members = useOptionalCompanyMembers(props.environmentId, props.projectId);
  const sendThread = useAtomCommand(teamMeshEnvironment.sendThreadToTeammate, {
    label: "send thread to teammate",
  });
  const [recipient, setRecipient] = useState<string | null>(members[0]?.recordId ?? null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const gt = useGT();

  const submit = async () => {
    if (sending) return;
    setSavingState(true);
    const res = await sendThread({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        toMemberId: recipient,
        ...(note.trim() !== "" ? { note: note.trim() } : {}),
        grantCollaborator: true,
      },
    });
    setSavingState(false);
    if (res._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not send thread")),
          description: String(squashAtomCommandFailure(res)),
        }),
      );
      return;
    }
    const targetName =
      recipient === null
        ? m(msg("Owner"))
        : (members.find((member) => member.recordId === recipient)?.name ?? recipient);
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("Thread sent")),
        description: m(msg`Sent to ${{ name: targetName }} and enabled collaboration.`),
      }),
    );
    props.onClose();
  };

  const setSavingState = setSending;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Send thread to a teammate</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Drops this thread into their Mission Control inbox and grants them co-prompt access.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-1.5">
              <Button
                size="xs"
                type="button"
                variant={recipient === null ? "default" : "outline"}
                onClick={() => setRecipient(null)}
              >
                <T>Owner</T>
              </Button>
              {members.map((member) => (
                <Button
                  key={member.recordId}
                  size="xs"
                  type="button"
                  variant={recipient === member.recordId ? "default" : "outline"}
                  onClick={() => setRecipient(member.recordId)}
                >
                  {member.name}
                </Button>
              ))}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="send-thread-note">
                <T>Note (optional)</T>
              </Label>
              <Input
                id="send-thread-note"
                placeholder={gt`Can you review this agent's plan?`}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T context="verb">Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={sending} onClick={() => void submit()}>
            {sending ? (
              <T>Sending…</T>
            ) : (
              <T>
                Send to{" "}
                <Var>
                  {recipient === null
                    ? gt`Owner`
                    : (members.find((member) => member.recordId === recipient)?.name ?? recipient)}
                </Var>
              </T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
