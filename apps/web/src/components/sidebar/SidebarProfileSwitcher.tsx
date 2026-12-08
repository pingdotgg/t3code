import type { DesktopProfile } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  AppWindowIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
} from "lucide-react";
import { part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { refreshDesktopProfilesState } from "~/state/desktopProfiles";
import { environmentThreadShells, localKeepAliveEnvironmentIds } from "~/state/threads";

import { CreateProfileDialog } from "../profiles/CreateProfileDialog";
import { ProfileAvatar } from "../profiles/ProfileAvatar";
import { openProfile, useDesktopProfiles } from "../profiles/useDesktopProfiles";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const isWorking = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

/** Threads this app's own backends (primary and local WSL) are running; switching quits them. */
function readWorkingThreadCount(): number {
  return localKeepAliveEnvironmentIds(appAtomRegistry.get(environmentCatalog.catalogValueAtom))
    .flatMap((environmentId) =>
      appAtomRegistry.get(environmentThreadShells.environmentThreadsAtom(environmentId)),
    )
    .filter((thread) => isWorking(thread.status)).length;
}

function WorkingThreadsWarning({ count }: { readonly count: number }) {
  const gt = useGT();
  return gt`${plural(
    { count },
    {
      one: "A thread is still working in this profile.",
      other: part`${{ count }} threads are still working in this profile.`,
    },
  )} Switching closes this window and stops them.`;
}

export function SidebarProfileSwitcher() {
  const gt = useGT();
  const navigate = useNavigate();
  const { state, current } = useDesktopProfiles();
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<{
    readonly profile: DesktopProfile;
    readonly working: number;
  } | null>(null);

  if (state === null || current === null) return null;

  const switchTo = (profile: DesktopProfile) => {
    if (profile.isCurrent) return;
    const working = readWorkingThreadCount();
    if (working > 0) {
      setPendingSwitch({ profile, working });
      return;
    }
    void openProfile(profile, "switch");
  };

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Menu
          onOpenChange={(open) => {
            if (open) refreshDesktopProfilesState();
          }}
        >
          <MenuTrigger render={<SidebarMenuButton aria-label={gt`Switch profile`} />}>
            <ProfileAvatar name={current.name} color={current.color} />
            <span className="min-w-0 truncate">{current.name}</span>
            <ChevronsUpDownIcon className="ms-auto size-3.5 text-muted-foreground" />
          </MenuTrigger>
          <MenuPopup side="top" align="start" className="w-72">
            <MenuGroup>
              <MenuGroupLabel>
                <T>Profiles</T>
              </MenuGroupLabel>
              {state.profiles.map((profile) => (
                <MenuItem key={profile.id} onClick={() => switchTo(profile)}>
                  <ProfileAvatar name={profile.name} color={profile.color} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <MenuItemLabel>{profile.name}</MenuItemLabel>
                      {profile.id === state.mobileProfileId ? (
                        <SmartphoneIcon
                          aria-label={gt`Shown in T3 Mobile`}
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      ) : null}
                    </span>
                    {profile.isCurrent || profile.isRunning ? (
                      <span className="block truncate text-xs text-muted-foreground">
                        {profile.isCurrent
                          ? gt`This window`
                          : gt({
                              context: "profile state, already running in another window",
                            })`Open in another window`}
                      </span>
                    ) : null}
                  </span>
                  {profile.isCurrent ? (
                    <CheckIcon className="size-4" />
                  ) : (
                    <Button
                      aria-label={gt`Open ${{ name: profile.name }} in a new window`}
                      size="icon-xs"
                      variant="ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        void openProfile(profile, "window");
                      }}
                    >
                      <AppWindowIcon />
                    </Button>
                  )}
                </MenuItem>
              ))}
            </MenuGroup>
            <MenuSeparator />
            <MenuItem onClick={() => setCreateOpen(true)}>
              <PlusIcon />
              <T>New profile…</T>
            </MenuItem>
            <MenuItem onClick={() => void navigate({ to: "/settings/profiles" })}>
              <SlidersHorizontalIcon />
              <T>Manage profiles…</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
        <CreateProfileDialog
          open={createOpen}
          profiles={state.profiles}
          copyFromId={null}
          onClose={() => setCreateOpen(false)}
        />
        <AlertDialog
          open={pendingSwitch !== null}
          onOpenChange={(open) => {
            if (!open) setPendingSwitch(null);
          }}
        >
          {pendingSwitch ? (
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {gt`Switch to ${{ name: pendingSwitch.profile.name }}?`}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <WorkingThreadsWarning count={pendingSwitch.working} />
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="ghost" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button
                  onClick={() => {
                    const target = pendingSwitch.profile;
                    setPendingSwitch(null);
                    void openProfile(target, "switch");
                  }}
                >
                  <T>Switch</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          ) : null}
        </AlertDialog>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
