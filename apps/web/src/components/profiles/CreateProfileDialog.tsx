import type { DesktopProfile, DesktopProfileCopySection } from "@t3tools/contracts";
import { InfoIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { PROFILE_COLORS } from "~/state/desktopProfiles";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { ProfileColorPicker } from "./ProfileColorPicker";
import { ProfileAvatar } from "./ProfileAvatar";
import { openProfile, runProfileAction } from "./useDesktopProfiles";

const COPY_SECTIONS: ReadonlyArray<{
  readonly id: DesktopProfileCopySection;
  readonly label: string;
}> = [
  { id: "rules", label: msg("Rules and permissions") },
  { id: "models", label: msg("Default models") },
  { id: "mcp", label: msg("MCP servers") },
  { id: "keybindings", label: msg("Keybindings") },
  { id: "appearance", label: msg("Appearance") },
];

const DEFAULT_COPY: ReadonlyArray<DesktopProfileCopySection> = [
  "rules",
  "models",
  "mcp",
  "keybindings",
];

export function CreateProfileDialog({
  open,
  profiles,
  copyFromId,
  onClose,
}: {
  readonly open: boolean;
  readonly profiles: ReadonlyArray<DesktopProfile>;
  /** The profile offered as the copy source; the current one when null. */
  readonly copyFromId: string | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      {open ? (
        <CreateProfileDialogPopup profiles={profiles} copyFromId={copyFromId} onClose={onClose} />
      ) : null}
    </Dialog>
  );
}

function CreateProfileDialogPopup({
  profiles,
  copyFromId,
  onClose,
}: {
  readonly profiles: ReadonlyArray<DesktopProfile>;
  readonly copyFromId: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const current = profiles.find((profile) => profile.isCurrent);
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>(
    () =>
      PROFILE_COLORS.find(
        (candidate) => !profiles.some((profile) => profile.color === candidate),
      ) ?? PROFILE_COLORS[2],
  );
  const [start, setStart] = useState<"scratch" | "copy">("copy");
  const [sourceId, setSourceId] = useState(copyFromId ?? current?.id ?? "default");
  const [copy, setCopy] = useState<ReadonlyArray<DesktopProfileCopySection>>(DEFAULT_COPY);
  const [openInWindow, setOpenInWindow] = useState(true);
  const [busy, setBusy] = useState(false);
  const trimmedName = name.trim();
  const valid = trimmedName.length > 0 && trimmedName.length <= 40;
  const source = profiles.find((profile) => profile.id === sourceId);

  const create = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const created = await runProfileAction(
      (bridge) =>
        bridge.create({
          name: trimmedName,
          color,
          copyFromProfileId: start === "copy" ? sourceId : null,
          copy: start === "copy" ? copy : [],
        }),
      gt`Could not create the profile`,
    );
    setBusy(false);
    if (created === null) return;
    onClose();
    if (openInWindow) void openProfile(created, "window");
  };

  return (
    <DialogPopup showCloseButton={!busy}>
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <T>New profile</T>
          </DialogTitle>
          <DialogDescription>
            <T>Has its own projects, threads and rules, like another T3 Code install.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            <div className="space-y-2">
              <span className="block text-sm font-medium">
                <T>Name and color</T>
              </span>
              <div className="flex items-center gap-3">
                <ProfileAvatar name={trimmedName || "?"} color={color} size="lg" />
                <Input
                  autoFocus
                  aria-label={gt`Profile name`}
                  className="flex-1"
                  disabled={busy}
                  maxLength={40}
                  placeholder={gt`e.g. Work or Clients`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="ps-12">
                <ProfileColorPicker value={color} onChange={setColor} />
              </div>
            </div>

            <div className="space-y-2">
              <span className="block text-sm font-medium">
                <T>Starting point</T>
              </span>
              <RadioGroup
                value={start}
                onValueChange={(value) => setStart(value === "scratch" ? "scratch" : "copy")}
              >
                <label className="flex cursor-pointer items-start gap-3">
                  <Radio className="mt-0.5" value="scratch" disabled={busy} />
                  <span className="min-w-0 text-sm">
                    <span className="block font-medium">
                      <T>From scratch</T>
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      <T>Default settings. No projects, rules or MCP servers.</T>
                    </span>
                  </span>
                </label>
                <div className="flex items-start gap-3">
                  <Radio
                    className="mt-1.5"
                    value="copy"
                    disabled={busy}
                    aria-label={gt`Copy from another profile`}
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span className="shrink-0">
                        <T>Copy from</T>
                      </span>
                      <Select
                        value={sourceId}
                        disabled={busy}
                        onValueChange={(value) => {
                          if (value === null) return;
                          setSourceId(value);
                          setStart("copy");
                        }}
                      >
                        <SelectTrigger aria-label={gt`Profile to copy from`} size="xs">
                          <SelectValue>{source?.name}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {profiles.map((profile) => (
                            <SelectItem key={profile.id} value={profile.id}>
                              {profile.name}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                    {start === "copy" ? (
                      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                        {COPY_SECTIONS.map((section) => (
                          <label
                            key={section.id}
                            className="flex cursor-pointer items-center gap-2 text-sm"
                          >
                            <Checkbox
                              checked={copy.includes(section.id)}
                              disabled={busy}
                              onCheckedChange={(checked) =>
                                setCopy((previous) =>
                                  checked === true
                                    ? [...previous, section.id]
                                    : previous.filter((id) => id !== section.id),
                                )
                              }
                            />
                            {resolve(section.label)}
                          </label>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Choose what to bring: rules, models, MCP servers, keybindings or
                          appearance.
                        </T>
                      </p>
                    )}
                  </div>
                </div>
              </RadioGroup>
            </div>

            <p className="flex gap-2 text-xs text-muted-foreground">
              <InfoIcon className="mt-px size-3.5 shrink-0" />
              <T>
                Claude, Codex, Cursor and other provider accounts, and T3 Code's own tools, are
                shared by every profile.
              </T>
            </p>

            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={openInWindow}
                disabled={busy}
                onCheckedChange={(checked) => setOpenInWindow(checked === true)}
              />
              <T>Open in a new window</T>
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" disabled={busy || !valid}>
            {busy ? <Spinner size="xs" /> : null} <T>Create profile</T>
          </Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  );
}
