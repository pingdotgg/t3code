import { useGT } from "gt-react";
import { LogOutIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SidebarMenu, SidebarMenuItem } from "../ui/sidebar";
import { useWrapperAuth } from "./WrapperAuthContext";

function formatAccountLabel(input: {
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly email: string;
}): string {
  const fullName = [input.firstName, input.lastName].filter(Boolean).join(" ").trim();
  return fullName.length > 0 ? fullName : input.email;
}

export function WrapperSidebarAccount() {
  const { isConfigured, isLoaded, isSignedIn, user, signOut } = useWrapperAuth();
  const gt = useGT();

  if (!isConfigured || !isLoaded || !isSignedIn || !user) {
    return null;
  }

  const label = formatAccountLabel(user);

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <div className="flex items-center justify-between gap-2 px-2 py-1.5">
          <div className="min-w-0">
            <p className="truncate text-xs font-medium text-sidebar-foreground">{label}</p>
            {label !== user.email ? (
              <p className="truncate text-2xs text-sidebar-muted-foreground">{user.email}</p>
            ) : null}
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Sign out`}
            onClick={() => {
              void signOut().catch((error: unknown) => {
                console.error("Sign-out failed", error);
              });
            }}
          >
            <LogOutIcon className="size-3.5" />
          </Button>
        </div>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
