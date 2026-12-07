import type {
  BotAvatar as BotAvatarValue,
  EnvironmentId,
  ModelSelection,
} from "@t3tools/contracts";
import { useId, useState } from "react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { Textarea } from "../ui/textarea";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarPicker } from "./BotAvatarPicker";
import { BotModelSelect } from "./BotModelSelect";
import { useOpenBotConversation } from "./useBotPlatform";

const INITIAL_AVATAR: BotAvatarValue = { shape: "circle", coverColor: "teal", faceColor: "black" };

export function CreateBotDialog({
  environmentId,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const formId = useId();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [avatar, setAvatar] = useState(INITIAL_AVATAR);
  const [modelSelection, setModelSelection] = useState<ModelSelection | null>(null);
  const [creating, setCreating] = useState(false);
  const createBot = useAtomCommand(botPlatformEnvironment.botsCreate);
  const { startSession } = useOpenBotConversation();
  const trimmedName = name.trim();

  const reset = () => {
    setName("");
    setDescription("");
    setInstructions("");
    setAvatar(INITIAL_AVATAR);
    setModelSelection(null);
  };

  const create = async () => {
    if (trimmedName.length === 0 || creating) return;
    setCreating(true);
    const created = await createBot({
      environmentId,
      input: {
        name: trimmedName,
        description: description.trim(),
        instructions: instructions.trim(),
        avatar,
        modelSelection,
      },
    });
    if (created._tag !== "Success") return setCreating(false);
    reset();
    setCreating(false);
    onOpenChange(false);
    await startSession(environmentId, created.value.bot.id);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New bot</DialogTitle>
          <DialogDescription>
            A bot keeps one ongoing conversation, its own memory, and its own workspace.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <div className="flex items-center gap-4">
              <BotAvatar
                avatar={avatar}
                name={trimmedName.length > 0 ? trimmedName : "New bot"}
                size="xl"
              />
              <div className="grid min-w-0 flex-1 gap-1.5">
                <Label htmlFor={`${formId}-name`}>Name</Label>
                <Input
                  id={`${formId}-name`}
                  autoFocus
                  placeholder={"Pebble"}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>
            <BotAvatarPicker value={avatar} onChange={setAvatar} />
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-description`}>Role</Label>
              <Input
                id={`${formId}-description`}
                placeholder={"Research buddy for the mobile app"}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-instructions`}>Instructions</Label>
              <Textarea
                id={`${formId}-instructions`}
                rows={4}
                placeholder={"How this bot should work and talk."}
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label>Engine</Label>
              <BotModelSelect
                environmentId={environmentId}
                value={modelSelection}
                onChange={setModelSelection}
                defaultLabel={"Default (Claude Haiku)"}
                ariaLabel={"Engine"}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={trimmedName.length === 0 || creating}>
            Create bot
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
