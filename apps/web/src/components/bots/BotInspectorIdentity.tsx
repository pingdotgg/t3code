import { useAtomValue } from "@effect/atom-react";
import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { PencilIcon, PinIcon, PinOffIcon, StarIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarPicker } from "./BotAvatarPicker";

function BotQuickEdit({
  environmentId,
  bot,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly onDone: () => void;
}) {
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description);
  const [instructions, setInstructions] = useState(bot.instructions);
  const [avatar, setAvatar] = useState(bot.avatar);
  const [busy, setBusy] = useState(false);
  const update = useAtomCommand(botPlatformEnvironment.botsUpdate);
  const trimmedName = name.trim();

  const save = async () => {
    if (trimmedName.length === 0 || busy) return;
    setBusy(true);
    const result = await update({
      environmentId,
      input: { botId: bot.id, name: trimmedName, description, instructions, avatar },
    });
    setBusy(false);
    if (result._tag === "Success") onDone();
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex items-center gap-3">
        <BotAvatar avatar={avatar} size="lg" />
        <Input aria-label={"Name"} value={name} onChange={(event) => setName(event.target.value)} />
      </div>
      <BotAvatarPicker value={avatar} onChange={setAvatar} />
      <Input
        aria-label={"Role"}
        placeholder={"Role"}
        value={description}
        onChange={(event) => setDescription(event.target.value)}
      />
      <Textarea
        aria-label={"Instructions"}
        placeholder={"How this bot should work and talk."}
        rows={4}
        value={instructions}
        onChange={(event) => setInstructions(event.target.value)}
      />
      <div className="flex justify-end gap-1">
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button size="xs" type="submit" disabled={busy || trimmedName.length === 0}>
          Save
        </Button>
      </div>
    </form>
  );
}

export function BotInspectorIdentity({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const canOperate = useAtomValue(botPlatformEnvironment.botsUpdate.permissionAtom(environmentId));
  const setRosterPrefs = useAtomCommand(botPlatformEnvironment.botsSetRosterPrefs);
  const setPrimary = useAtomCommand(botPlatformEnvironment.botsSetPrimary);
  const deleteBot = useAtomCommand(botPlatformEnvironment.botsDelete);
  const pinned = bot.pinnedAt !== null;

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    await action();
    setBusy(false);
  };

  const confirmDelete = async () => {
    const confirmed = await (requestConfirmDialog(`Delete ${bot.name}? This cannot be undone.`, {
      variant: "destructive",
    }) ?? Promise.resolve(false));
    if (confirmed) await run(() => deleteBot({ environmentId, input: { botId: bot.id } }));
  };

  if (editing) {
    return (
      <BotQuickEdit environmentId={environmentId} bot={bot} onDone={() => setEditing(false)} />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <BotAvatar avatar={bot.avatar} size="lg" primary={bot.isPrimary} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-semibold text-foreground">{bot.name}</span>
          {bot.description.length > 0 ? (
            <span className="truncate text-xs text-muted-foreground">{bot.description}</span>
          ) : null}
        </div>
      </div>
      {bot.instructions.length > 0 ? (
        <p className="line-clamp-4 text-xs whitespace-pre-wrap text-muted-foreground">
          {bot.instructions}
        </p>
      ) : null}
      {canOperate ? (
        <div className="flex flex-wrap gap-1">
          <Button size="xs" variant="outline" onClick={() => setEditing(true)}>
            <PencilIcon />
            Edit
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(() =>
                setRosterPrefs({
                  environmentId,
                  input: { prefs: [{ botId: bot.id, pinned: !pinned }] },
                }),
              )
            }
          >
            {pinned ? <PinOffIcon /> : <PinIcon />}
            {pinned ? "Unpin" : "Pin"}
          </Button>
          {bot.isPrimary ? null : (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(() => setPrimary({ environmentId, input: { botId: bot.id } }))
              }
            >
              <StarIcon />
              Make primary
            </Button>
          )}
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={busy}
            onClick={() => void confirmDelete()}
          >
            <Trash2Icon />
            Delete
          </Button>
        </div>
      ) : null}
    </div>
  );
}
