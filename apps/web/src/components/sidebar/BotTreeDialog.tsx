import type { EnvironmentBot, EnvironmentBotFolder } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useBotTreeActions } from "../../hooks/useBotTreeActions";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

export type BotTreeDialogRequest =
  | {
      readonly kind: "new-folder";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly assignment: string;
    }
  | { readonly kind: "rename-folder"; readonly folder: EnvironmentBotFolder }
  | { readonly kind: "new-bot"; readonly folder: EnvironmentBotFolder }
  | {
      readonly kind: "new-group";
      readonly folder: EnvironmentBotFolder;
      /** Single bots in the folder's assignment. */
      readonly candidates: readonly EnvironmentBot[];
    };

export function BotTreeDialog(props: {
  readonly request: BotTreeDialogRequest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { request } = props;
  const actions = useBotTreeActions();
  const [name, setName] = useState(
    request.kind === "rename-folder" ? request.folder.folder.name : "",
  );
  const [role, setRole] = useState("");
  const [members, setMembers] = useState<readonly string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const trimmedName = name.trim();
  const canSubmit =
    trimmedName !== "" && !submitting && (request.kind !== "new-group" || members.length > 0);

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    const result = await (() => {
      switch (request.kind) {
        case "new-folder":
          return actions.addFolder(request.environmentId, request.projectId, trimmedName);
        case "rename-folder":
          return actions.renameFolder(request.folder, trimmedName);
        case "new-bot":
          return actions.addBot(request.folder, { name: trimmedName, role: role.trim() });
        case "new-group":
          return actions.addBot(request.folder, { name: trimmedName, role: role.trim(), members });
      }
    })();
    setSubmitting(false);
    if (result._tag === "Success") props.onClose();
  };

  const title = (() => {
    switch (request.kind) {
      case "new-folder":
        return gt`New folder in ${{ assignment: request.assignment }}`;
      case "rename-folder":
        return gt`Rename folder`;
      case "new-bot":
        return gt`New bot in ${{ folder: request.folder.folder.name }}`;
      case "new-group":
        return gt`New group chat in ${{ folder: request.folder.folder.name }}`;
    }
  })();
  const description = (() => {
    switch (request.kind) {
      case "new-folder":
        return gt`A folder holds bots and group chats. Their chats run in this assignment.`;
      case "rename-folder":
        return null;
      case "new-bot":
        return gt`Its role is given to the model. Pick its model and see its notes in Settings → Bots.`;
      case "new-group":
        return gt`Give the group a task: its lead hands members their parts and tells you what they report back.`;
    }
  })();
  const withRole = request.kind === "new-bot" || request.kind === "new-group";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-4">
              <div className="grid gap-1.5">
                <Label htmlFor="bot-tree-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="bot-tree-name"
                  autoFocus
                  maxLength={64}
                  value={name}
                  placeholder={
                    request.kind === "new-folder" || request.kind === "rename-folder"
                      ? gt`For example: Research`
                      : request.kind === "new-group"
                        ? gt`For example: Launch crew`
                        : gt`For example: Forge`
                  }
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              {withRole ? (
                <div className="grid gap-1.5">
                  <Label htmlFor="bot-tree-role">
                    {request.kind === "new-group" ? <T>Purpose</T> : <T>Role</T>}
                  </Label>
                  <Input
                    id="bot-tree-role"
                    maxLength={2000}
                    value={role}
                    placeholder={
                      request.kind === "new-group"
                        ? gt`For example: Friday launch`
                        : gt`For example: team lead, builder, research, email assistant`
                    }
                    onChange={(event) => setRole(event.target.value)}
                  />
                </div>
              ) : null}
              {request.kind === "new-group" ? (
                <div className="grid gap-1.5">
                  <span className="text-sm">
                    <T>Members</T>
                  </span>
                  {request.candidates.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      <T>Add a bot to this assignment first.</T>
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {request.candidates.map((candidate) => {
                        const index = members.indexOf(candidate.bot.id);
                        return (
                          <Button
                            key={candidate.key}
                            type="button"
                            size="xs"
                            variant={index === -1 ? "outline" : "secondary"}
                            aria-pressed={index !== -1}
                            onClick={() =>
                              setMembers((current) =>
                                index === -1
                                  ? [...current, candidate.bot.id]
                                  : current.filter((id) => id !== candidate.bot.id),
                              )
                            }
                          >
                            {candidate.bot.name}
                            {index === 0 ? (
                              <span className="text-muted-foreground">
                                <T>· lead</T>
                              </span>
                            ) : null}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                  <p className="text-xs text-muted-foreground">
                    <T>The first member you add leads the chat and answers you.</T>
                  </p>
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {request.kind === "rename-folder" ? <T>Rename</T> : <T>Create</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
