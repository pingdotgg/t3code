import { T } from "gt-react";
import { LogInIcon, RotateCwIcon, UserIcon } from "lucide-react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { useCloudAuth } from "../../cloud/oidcAuth";
import { useCloudAuthPrompt } from "../../cloud/useCloudAuthPrompt";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { useCoveConnectAccountPage } from "./CoveConnectAccountPages";

export function CoveConnectSidebarAvatar() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredCoveConnectSidebarAvatar />;
}

function ConfiguredCoveConnectSidebarAvatar() {
  const { isLoaded, isSignedIn, user } = useCloudAuth();
  const accountPage = useCoveConnectAccountPage();

  if (!isLoaded || !isSignedIn) return null;

  return (
    <>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => accountPage.open?.()}>
            <UserIcon />
            <span className="truncate">{user?.name ?? user?.email ?? <T>Account</T>}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      {accountPage.portals}
    </>
  );
}

export function CoveConnectSidebarSignIn() {
  const { isLoaded, isSignedIn, loadFailed } = useCloudAuth();
  const { openAuthPrompt } = useCloudAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={openAuthPrompt}>
            <RotateCwIcon />
            <span>
              <T>Retry sign-in</T>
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
            <T>Sign in</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
