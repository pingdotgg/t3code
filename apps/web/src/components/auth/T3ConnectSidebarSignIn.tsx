import { T, useGT, useMessages } from "gt-react";
import { LogInIcon, LogOutIcon, RotateCwIcon, UserIcon } from "lucide-react";

import { useCloudAuth } from "../../cloud/openConnectAuth";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { T3_CONNECT_ACCOUNT_PAGES } from "./T3ConnectAccountPages";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

function accountInitials(displayName: string | null, email: string | null): string {
  const source = (displayName || email || "MN").trim();
  const parts = source.split(/[\s@._-]+/u).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function T3ConnectSidebarSignIn() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectSidebarSignIn />;
}

export function T3ConnectSidebarAvatar() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectSidebarAvatar />;
}

function ConfiguredT3ConnectSidebarAvatar() {
  const { isLoaded, isSignedIn, account, openAccount, signOut } = useCloudAuth();
  const gt = useGT();
  const m = useMessages();

  if (!isLoaded || !isSignedIn || !account) return null;

  const label = account.displayName ?? account.email ?? gt("Account");
  const initials = accountInitials(account.displayName, account.email);

  return (
    <Menu>
      <MenuTrigger
        aria-label={label}
        render={
          <button
            className="mb-1! inline-flex cursor-pointer items-center justify-center rounded-lg! p-1! text-foreground outline-none hover:bg-sidebar-row-hover! focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            type="button"
          />
        }
      >
        {account.avatarUrl ? (
          <img alt={label} className="size-7 rounded-full object-cover" src={account.avatarUrl} />
        ) : (
          <span className="flex size-7 items-center justify-center rounded-full border bg-secondary text-xs font-medium text-foreground">
            {initials}
          </span>
        )}
      </MenuTrigger>
      <MenuPopup align="start" side="top">
        <div className="px-2.5 py-1.5">
          <p className="truncate text-xs font-medium text-foreground">{label}</p>
          {account.email && account.displayName ? (
            <p className="truncate text-2xs text-muted-foreground">{account.email}</p>
          ) : null}
        </div>
        <MenuSeparator />
        <MenuItem onClick={() => openAccount("account")}>
          <UserIcon className="size-4" />
          <T>Manage account</T>
        </MenuItem>
        {T3_CONNECT_ACCOUNT_PAGES.map((page) => (
          <MenuItem key={page.url} onClick={() => openAccount(page.url)}>
            {page.icon}
            <span>{m(page.label)}</span>
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem variant="destructive" onClick={() => void signOut()}>
          <LogOutIcon className="size-4" />
          <T>Sign out</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function ConfiguredT3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn, status, retryLoad } = useCloudAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (status === "error") {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryLoad}>
            <RotateCwIcon />
            <span>
              <T>Retry OpenConnect</T>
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
            <T>Sign in to OpenConnect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
