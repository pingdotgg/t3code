import {
  LAN_GROUP_MEMBER_NAME_MAX_LENGTH,
  LAN_GROUP_NAME_MAX_LENGTH,
  type LanGroupId,
  parseLanGroupInviteUrl,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState, type FormEvent } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { getLanGroupClient } from "../client/hooks";
import { errorText } from "./feedback";

const DISPLAY_NAME_KEY = "t3.lanGroup.displayName";

function readDisplayName(): string {
  try {
    return localStorage.getItem(DISPLAY_NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberDisplayName(name: string): void {
  try {
    localStorage.setItem(DISPLAY_NAME_KEY, name);
  } catch {}
}

type GroupDialogKind = "create" | "join";

/** Create a group this computer hosts, or join one from an invite link. */
export function LanGroupFormDialog({
  kind,
  onClose,
  onDone,
}: {
  readonly kind: GroupDialogKind;
  readonly onClose: () => void;
  readonly onDone: (groupId: LanGroupId) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const [groupName, setGroupName] = useState("");
  const [inviteUrl, setInviteUrl] = useState("");
  const [myName, setMyName] = useState(readDisplayName);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = kind === "create" ? groupName.trim() : inviteUrl.trim();
  const ready = first !== "" && myName.trim() !== "" && !submitting;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    if (kind === "join" && parseLanGroupInviteUrl(first) === null) {
      setError(
        gt(
          "This is not a group invite link. Copy the whole link the group owner sent, starting with https://.",
        ),
      );
      return;
    }
    setSubmitting(true);
    setError(null);
    const name = myName.trim();
    const client = getLanGroupClient();
    const result = await (
      kind === "create"
        ? client.create({ name: first, ownerName: name })
        : client.join({ inviteUrl: first, name })
    ).then(
      (ref) => ref,
      (failure: unknown) => errorText(failure),
    );
    setSubmitting(false);
    if (typeof result === "string") {
      setError(result);
      return;
    }
    rememberDisplayName(name);
    onDone(result.groupId);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {kind === "create" ? <T>Create a LAN group</T> : <T>Join a LAN group</T>}
          </DialogTitle>
          <DialogDescription>
            {kind === "create" ? (
              <T>
                The group lives on this computer. People on the same network join with its invite
                link, from T3 Code or a browser.
              </T>
            ) : (
              <T>
                Paste the invite link the group owner sent you. T3 Code checks the owner's
                certificate from the link, so no security warning appears.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <form className="flex flex-col gap-4" id={formId} onSubmit={submit}>
            {kind === "create" ? (
              <label className="flex flex-col gap-1.5 text-sm font-medium">
                {gt("Group name")}
                <Input
                  autoFocus
                  maxLength={LAN_GROUP_NAME_MAX_LENGTH}
                  value={groupName}
                  onChange={(event) => setGroupName(event.target.value)}
                />
              </label>
            ) : (
              <label className="flex flex-col gap-1.5 text-sm font-medium">
                {gt("Invite link")}
                <Input
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://"
                  value={inviteUrl}
                  onChange={(event) => {
                    setInviteUrl(event.target.value);
                    setError(null);
                  }}
                />
              </label>
            )}
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              {gt("Your name in the group")}
              <Input
                autoComplete="name"
                maxLength={LAN_GROUP_MEMBER_NAME_MAX_LENGTH}
                value={myName}
                onChange={(event) => setMyName(event.target.value)}
              />
            </label>
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!ready}>
            {kind === "create" ? (
              <T context="button, creates a LAN group">Create group</T>
            ) : (
              <T context="button, joins a LAN group">Join group</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
