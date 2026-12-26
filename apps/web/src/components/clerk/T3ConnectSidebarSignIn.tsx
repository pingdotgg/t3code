import { useAuth, useClerk, useUser } from "@clerk/react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { CircleUserRoundIcon, LogInIcon, LogOutIcon, RotateCwIcon } from "lucide-react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { retryClerkLoad, useClerkLoadFailed } from "./clerkLoadFailure";
import { useT3ConnectAccountPage } from "./T3ConnectAccountPages";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

export function T3ConnectSidebarSignIn() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectSidebarSignIn />;
}

export function T3ConnectSidebarAccount() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectSidebarAccount />;
}

function ConfiguredT3ConnectSidebarAccount() {
  const { user } = useUser();
  const clerk = useClerk();
  const gt = useGT();
  const accountPage = useT3ConnectAccountPage();

  if (!user) return null;

  const email = user.primaryEmailAddress?.emailAddress ?? null;
  const name = user.fullName ?? user.username ?? email ?? "T3 Connect";
  const detail = [user.username, email].find((value) => value && value !== name);

  const signOut = async () => {
    const result = await settlePromise(() => clerk.signOut());
    if (result._tag === "Success") return;
    toastManager.add({ type: "error", title: gt`Couldn't sign out` });
  };

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Menu>
          <MenuTrigger
            render={<SidebarMenuButton variant="page" className="pointer-coarse:min-h-11" />}
          >
            <PullRequestActorAvatar actor={{ login: name, name: null, avatarUrl: user.imageUrl }} />
            <span>{name}</span>
          </MenuTrigger>
          <MenuPopup align="start" side="top" className="w-(--anchor-width) max-w-64">
            {detail ? (
              <MenuGroup>
                <MenuGroupLabel>
                  <span className="block truncate">{detail}</span>
                </MenuGroupLabel>
              </MenuGroup>
            ) : null}
            <MenuItem onClick={() => accountPage.open?.("account")}>
              <CircleUserRoundIcon />
              <MenuItemLabel>
                <T>Manage account</T>
              </MenuItemLabel>
            </MenuItem>
            <MenuItem onClick={() => void signOut()}>
              <LogOutIcon />
              <MenuItemLabel>
                <T>Sign out</T>
              </MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
        {accountPage.portals}
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function ConfiguredT3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryClerkLoad}>
            <RotateCwIcon />
            <span>
              <T>Retry T3 Connect</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <LogInIcon />
          <span>
            <T>Sign in to T3 Connect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
