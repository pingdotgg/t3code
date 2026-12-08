import type { DesktopProfile, DesktopProfilesState } from "@t3tools/contracts";
import {
  AppWindowIcon,
  CopyIcon,
  PencilIcon,
  PlusIcon,
  SmartphoneIcon,
  Trash2Icon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { CreateProfileDialog } from "../profiles/CreateProfileDialog";
import { ProfileColorPicker } from "../profiles/ProfileColorPicker";
import { ProfileAvatar } from "../profiles/ProfileAvatar";
import { openProfile, runProfileAction, useDesktopProfiles } from "../profiles/useDesktopProfiles";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

export function ProfilesSettings() {
  const gt = useGT();
  const { state, error, refresh } = useDesktopProfiles();
  const [creating, setCreating] = useState<{ readonly copyFromId: string | null } | null>(null);
  const [editing, setEditing] = useState<DesktopProfile | null>(null);
  const [deleting, setDeleting] = useState<DesktopProfile | null>(null);

  if (state === null) {
    if (error === null) return null;
    return (
      <SettingsPageContainer>
        <SettingsSection id="profiles" title={gt`Profiles`}>
          <SettingsRow
            title={error}
            control={
              <Button size="xs" variant="outline" onClick={refresh}>
                <T>Retry</T>
              </Button>
            }
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  const mobileProfile = state.profiles.find((profile) => profile.id === state.mobileProfileId);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="profiles"
        title={gt`Profiles`}
        description={gt`Each profile works like a separate T3 Code install, with its own window.`}
        headerAction={
          <Button size="sm" variant="outline" onClick={() => setCreating({ copyFromId: null })}>
            <PlusIcon />
            <T>New profile</T>
          </Button>
        }
      >
        {state.profiles.map((profile) => (
          <ProfileRow
            key={profile.id}
            profile={profile}
            state={state}
            onEdit={() => setEditing(profile)}
            onDuplicate={() => setCreating({ copyFromId: profile.id })}
            onDelete={() => setDeleting(profile)}
          />
        ))}
      </SettingsSection>

      <SettingsSection id="profiles-mobile" title={gt`T3 Mobile`}>
        <SettingsRow
          title={gt`Profile shown in T3 Mobile`}
          description={gt`Only its projects and threads reach your phone and other remote devices. Network access and Tailscale apply to this profile alone; the others stay on this computer.`}
          control={
            <Select
              value={state.mobileProfileId}
              onValueChange={(value) => {
                if (value === null || value === state.mobileProfileId) return;
                void runProfileAction(
                  (bridge) => bridge.setMobile(value),
                  gt`Could not change the T3 Mobile profile`,
                );
              }}
            >
              <SelectTrigger aria-label={gt`Profile shown in T3 Mobile`} size="sm">
                <SmartphoneIcon className="size-3.5" />
                <SelectValue>{mobileProfile?.name}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {state.profiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {profile.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="profiles-shared" title={gt`What profiles share`}>
        <div className="grid gap-4 px-4 py-3 text-sm sm:grid-cols-2">
          <div className="space-y-1.5">
            <p className="font-medium">
              <T>Shared</T>
            </p>
            <ul className="list-disc space-y-1 ps-4 text-muted-foreground">
              <li>
                <T>Claude, Codex, Cursor and other provider accounts</T>
              </li>
              <li>
                <T>T3 Code's own tools</T>
              </li>
            </ul>
          </div>
          <div className="space-y-1.5">
            <p className="font-medium">
              <T>Each profile's own</T>
            </p>
            <ul className="list-disc space-y-1 ps-4 text-muted-foreground">
              <li>
                <T>Projects and threads</T>
              </li>
              <li>
                <T>Rules, permissions and models</T>
              </li>
              <li>
                <T>MCP servers, keybindings and appearance</T>
              </li>
              <li>
                <T>Paired devices</T>
              </li>
            </ul>
          </div>
        </div>
      </SettingsSection>

      <CreateProfileDialog
        open={creating !== null}
        profiles={state.profiles}
        copyFromId={creating?.copyFromId ?? null}
        onClose={() => setCreating(null)}
      />
      <EditProfileDialog profile={editing} onClose={() => setEditing(null)} />
      <DeleteProfileDialog profile={deleting} onClose={() => setDeleting(null)} />
    </SettingsPageContainer>
  );
}

function ProfileRow({
  profile,
  state,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  readonly profile: DesktopProfile;
  readonly state: DesktopProfilesState;
  readonly onEdit: () => void;
  readonly onDuplicate: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const isMobile = profile.id === state.mobileProfileId;
  const deleteBlockedReason = profile.isDefault
    ? gt`The default profile cannot be deleted.`
    : profile.isCurrent
      ? gt`Switch to another profile to delete this one.`
      : isMobile
        ? gt`Choose another profile for T3 Mobile first.`
        : profile.isRunning
          ? gt`Close this profile's window to delete it.`
          : null;

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <ProfileAvatar name={profile.name} color={profile.color} size="md" />
          <span className="min-w-0 truncate">{profile.name}</span>
          {profile.isDefault ? (
            <Badge size="sm" variant="secondary">
              <T>Default</T>
            </Badge>
          ) : null}
          {isMobile ? (
            <Badge size="sm" variant="info">
              <SmartphoneIcon />
              <T>T3 Mobile</T>
            </Badge>
          ) : null}
          {profile.isCurrent ? (
            <Badge size="sm" variant="outline">
              <T>This window</T>
            </Badge>
          ) : profile.isRunning ? (
            <Badge size="sm" variant="outline">
              <T context="profile state, running in another window">Open</T>
            </Badge>
          ) : null}
        </span>
      }
      description={profile.homePath}
      control={
        <div className="flex items-center gap-1">
          <SharedTooltipTrigger
            label={gt`Rename or recolor`}
            render={
              <Button
                aria-label={gt`Rename or recolor ${{ name: profile.name }}`}
                size="icon-sm"
                variant="ghost"
                onClick={onEdit}
              />
            }
          >
            <PencilIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label={gt`Duplicate`}
            render={
              <Button
                aria-label={gt`Duplicate ${{ name: profile.name }}`}
                size="icon-sm"
                variant="ghost"
                onClick={onDuplicate}
              />
            }
          >
            <CopyIcon />
          </SharedTooltipTrigger>
          {profile.isCurrent ? null : (
            <SharedTooltipTrigger
              label={gt`Open in a new window`}
              render={
                <Button
                  aria-label={gt`Open ${{ name: profile.name }} in a new window`}
                  size="icon-sm"
                  variant="ghost"
                  onClick={() => void openProfile(profile, "window")}
                />
              }
            >
              <AppWindowIcon />
            </SharedTooltipTrigger>
          )}
          <SharedTooltipTrigger
            label={deleteBlockedReason ?? gt`Delete`}
            render={
              <span>
                <Button
                  aria-label={gt`Delete ${{ name: profile.name }}`}
                  disabled={deleteBlockedReason !== null}
                  size="icon-sm"
                  variant="ghost"
                  onClick={onDelete}
                >
                  <Trash2Icon />
                </Button>
              </span>
            }
          />
        </div>
      }
    />
  );
}

function EditProfileDialog({
  profile,
  onClose,
}: {
  readonly profile: DesktopProfile | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={profile !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {profile ? (
        <EditProfileDialogPopup key={profile.id} profile={profile} onClose={onClose} />
      ) : null}
    </Dialog>
  );
}

function EditProfileDialogPopup({
  profile,
  onClose,
}: {
  readonly profile: DesktopProfile;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(profile.name);
  const [color, setColor] = useState(profile.color);
  const [busy, setBusy] = useState(false);
  const trimmedName = name.trim();
  const valid = trimmedName.length > 0 && trimmedName.length <= 40;

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const saved = await runProfileAction(
      (bridge) => bridge.update({ id: profile.id, name: trimmedName, color }),
      gt`Could not save the profile`,
    );
    setBusy(false);
    if (saved !== null) onClose();
  };

  return (
    <DialogPopup showCloseButton={!busy}>
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <T>Edit profile</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <ProfileAvatar name={trimmedName || "?"} color={color} size="lg" />
              <Input
                autoFocus
                aria-label={gt`Profile name`}
                className="flex-1"
                disabled={busy}
                maxLength={40}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="ps-12">
              <ProfileColorPicker value={color} onChange={setColor} />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" disabled={busy || !valid}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  );
}

function DeleteProfileDialog({
  profile,
  onClose,
}: {
  readonly profile: DesktopProfile | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);

  const remove = async (target: DesktopProfile) => {
    setBusy(true);
    await runProfileAction((bridge) => bridge.remove(target.id), gt`Could not delete the profile`);
    setBusy(false);
    onClose();
  };

  return (
    <AlertDialog
      open={profile !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      {profile ? (
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete ${{ name: profile.name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`This deletes the profile's threads, settings and data folder from this computer. Your project folders are not touched.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" disabled={busy} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void remove(profile)}>
              <T>Delete profile</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      ) : null}
    </AlertDialog>
  );
}
