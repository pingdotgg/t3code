import {
  LAN_GROUP_RETURN_REASON_MAX_LENGTH,
  type LanGroupAssignee,
  type LanGroupId,
  type LanGroupMemberId,
  type LanGroupSnapshot,
  type LanGroupTaskChangeId,
  type LanGroupTaskChangeProposal,
  type LanGroupTaskId,
} from "@t3tools/contracts";
import { T, useGT, useLocale } from "gt-react";
import { CheckIcon, FilePenLineIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { sendLanGroupCommand } from "../client/hooks";
import { assigneeName, memberName } from "./cards.logic";

/**
 * An AI at work proposes to change or delete a task: what would change, before and after, and
 * why. The task's requester and the group owner agree or decline here; everyone sees who did and
 * when, and whether the change could still be made.
 */
export function LanGroupTaskChangeCard({
  groupId,
  proposalId,
  snapshot,
  onOpenTask,
}: {
  readonly groupId: LanGroupId;
  readonly proposalId: LanGroupTaskChangeId;
  readonly snapshot: LanGroupSnapshot;
  readonly onOpenTask: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const proposal = snapshot.taskChanges?.find((entry) => entry.id === proposalId);
  if (proposal === undefined) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>This card is no longer available.</T>
      </p>
    );
  }
  const nameOf = (memberId: LanGroupMemberId) =>
    memberName(snapshot.members, memberId) ?? gt("A former member");
  const whoLabel = (assignee: LanGroupAssignee) => {
    const who = assigneeName(assignee, snapshot.members);
    if (who.kind === "group-ai") return gt("Group AI");
    const name = who.name ?? gt("A former member");
    return who.kind === "member-ai" ? gt("{name}'s AI", { name }) : name;
  };
  const ai = whoLabel(proposal.proposedBy);
  const deleting = proposal.change.kind === "delete";
  const task = snapshot.tasks.find((entry) => entry.id === proposal.taskId);
  return (
    <div className="flex w-full max-w-xl min-w-0 flex-col overflow-hidden rounded-xl border border-border/60 bg-card">
      <div className="flex min-w-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-3.5 py-2 text-sm">
        <span className="flex shrink-0 text-primary [&_svg]:size-4">
          {deleting ? <Trash2Icon /> : <FilePenLineIcon />}
        </span>
        <span className="min-w-0 truncate font-medium text-foreground">
          {deleting
            ? gt("{ai} proposes deleting a task", { ai })
            : gt("{ai} proposes changing a task", { ai })}
        </span>
        <span className="flex-1" />
        <StatusBadge proposal={proposal} />
      </div>
      <div className="flex min-w-0 flex-col gap-3 px-3.5 py-3">
        <p className="truncate text-xs text-muted-foreground">
          {gt("For the task “{title}”", { title: proposal.before.title })}
        </p>
        {deleting ? (
          <p className="text-sm text-foreground">
            {gt("Delete it from the group board; it never counts as done.")}
          </p>
        ) : (
          <ChangeRows proposal={proposal} whoLabel={whoLabel} />
        )}
        {proposal.reason.trim() === "" ? null : (
          <p className="text-sm whitespace-pre-wrap text-foreground">
            {gt("Why: {reason}", { reason: proposal.reason })}
          </p>
        )}
        {proposal.status === "pending" ? (
          <PendingActions
            groupId={groupId}
            proposal={proposal}
            snapshot={snapshot}
            nameOf={nameOf}
          />
        ) : (
          <Settled proposal={proposal} nameOf={nameOf} />
        )}
        {task !== undefined && task.archivedAt == null ? (
          <div className="flex justify-end">
            <Button size="sm" variant="outline" onClick={() => onOpenTask(task.id)}>
              <T>View</T>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Each field the proposal changes, as it was and as it would be. */
function ChangeRows({
  proposal,
  whoLabel,
}: {
  readonly proposal: LanGroupTaskChangeProposal;
  readonly whoLabel: (assignee: LanGroupAssignee) => string;
}) {
  const gt = useGT();
  if (proposal.change.kind !== "update") return null;
  const { fields } = proposal.change;
  const { before } = proposal;
  const rows: Array<{ readonly label: string; readonly from: string; readonly to: string }> = [];
  if (fields.title !== undefined && fields.title !== before.title) {
    rows.push({ label: gt("Title"), from: before.title, to: fields.title });
  }
  if (fields.details !== undefined && fields.details !== before.details) {
    rows.push({ label: gt("Details"), from: before.details, to: fields.details });
  }
  if (fields.acceptanceCriteria !== undefined) {
    const from = before.acceptanceCriteria.join("\n");
    const to = fields.acceptanceCriteria.join("\n");
    if (from !== to) rows.push({ label: gt("Done when"), from, to });
  }
  if (fields.assignee !== undefined) {
    const from = whoLabel(before.assignee);
    const to = whoLabel(fields.assignee);
    if (from !== to) {
      rows.push({ label: gt("For", { $context: "who a new group task goes to" }), from, to });
    }
  }
  return (
    <dl className="flex min-w-0 flex-col gap-2">
      {rows.map((row) => (
        <div key={row.label} className="flex min-w-0 flex-col gap-0.5 text-sm">
          <dt className="text-xs text-muted-foreground">{row.label}</dt>
          {/* Text added where there was none, or taken out, shows on one side only. */}
          {row.from === "" ? null : (
            <dd className="whitespace-pre-wrap text-muted-foreground line-through">{row.from}</dd>
          )}
          {row.to === "" ? null : <dd className="whitespace-pre-wrap text-foreground">{row.to}</dd>}
        </div>
      ))}
    </dl>
  );
}

function StatusBadge({ proposal }: { readonly proposal: LanGroupTaskChangeProposal }) {
  const gt = useGT();
  switch (proposal.status) {
    case "pending":
      return (
        <Badge variant="warning">
          {gt("Waiting", { $context: "an AI's request no one settled yet" })}
        </Badge>
      );
    case "approved":
      return <Badge variant="success">{gt("Approved")}</Badge>;
    case "declined":
      return (
        <Badge variant="secondary">
          {gt("Declined", { $context: "an AI's request was refused" })}
        </Badge>
      );
    case "stale":
      return (
        <Badge variant="secondary">
          {gt("Not made", { $context: "an agreed task change the board could no longer make" })}
        </Badge>
      );
  }
}

function Settled({
  proposal,
  nameOf,
}: {
  readonly proposal: LanGroupTaskChangeProposal;
  readonly nameOf: (memberId: LanGroupMemberId) => string;
}) {
  const gt = useGT();
  const when = formatRelativeTimeLabel(proposal.updatedAt);
  const name = proposal.resolvedBy === null ? gt("A former member") : nameOf(proposal.resolvedBy);
  return (
    <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
      <p>
        {proposal.status === "declined"
          ? gt("{name} declined it, {when}", { name, when })
          : gt("{name} agreed, {when}", { name, when })}
      </p>
      {proposal.status === "declined" && proposal.declineReason !== null ? (
        <p className="whitespace-pre-wrap">
          {gt("Reason: {reason}", { reason: proposal.declineReason })}
        </p>
      ) : null}
      {proposal.status === "stale" ? (
        <p className="whitespace-pre-wrap">
          {gt("It could not be made: {reason}", { reason: proposal.staleReason ?? "" })}
        </p>
      ) : null}
    </div>
  );
}

function PendingActions({
  groupId,
  proposal,
  snapshot,
  nameOf,
}: {
  readonly groupId: LanGroupId;
  readonly proposal: LanGroupTaskChangeProposal;
  readonly snapshot: LanGroupSnapshot;
  readonly nameOf: (memberId: LanGroupMemberId) => string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // The host settles it at once and sends the card its new state.
  const send = async (decision: "approve" | "decline", text: string | null) => {
    setSending(true);
    setFailure(null);
    try {
      await sendLanGroupCommand(groupId, {
        type: "task-change.answer",
        proposalId: proposal.id,
        decision,
        reason: text,
      });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  if (!proposal.deciders.includes(snapshot.me)) {
    return (
      <p className="text-xs text-muted-foreground">
        {gt("Waiting for {names}", {
          names: new Intl.ListFormat(locale, { type: "disjunction" }).format(
            proposal.deciders.map(nameOf),
          ),
        })}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2.5">
      {declining ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const text = reason.trim();
            void send("decline", text === "" ? null : text);
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            {gt("Why not (optional, the AI reads it)")}
            <Textarea
              autoFocus
              rows={2}
              maxLength={LAN_GROUP_RETURN_REASON_MAX_LENGTH}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div className="flex items-center gap-1.5">
            <Button type="submit" size="xs" variant="destructive-outline" disabled={sending}>
              <XIcon aria-hidden />
              {gt("Decline", { $context: "refuse what an AI asks to do" })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={sending}
              onClick={() => setDeclining(false)}
            >
              {gt("Cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="xs" disabled={sending} onClick={() => void send("approve", null)}>
            <CheckIcon aria-hidden />
            {gt("Approve", { $context: "let an AI do what it asks" })}
          </Button>
          <Button size="xs" variant="outline" disabled={sending} onClick={() => setDeclining(true)}>
            <XIcon aria-hidden />
            {gt("Decline…", { $context: "refuse what an AI asks, then give a reason" })}
          </Button>
        </div>
      )}
      {failure !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
