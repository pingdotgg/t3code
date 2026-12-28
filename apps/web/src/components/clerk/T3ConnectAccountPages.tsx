import { ServerIcon, ShieldIcon, SmartphoneIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useCabriCodeAuth } from "../../cloud/cabricodeAuth";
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
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { AccountSecurityPage } from "./AccountSecurityPage";
import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";

const T3_CONNECT_ACCOUNT_PAGES = [
  {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    label: "CabriCode Cloud",
    url: "t3-connect",
    icon: <ServerIcon className="size-4" />,
    content: <T3ConnectUserProfilePage />,
  },
  {
    label: msg("Mobile clients"),
    url: "mobile-clients",
    icon: <SmartphoneIcon className="size-4" />,
    content: <MobileClientsUserProfilePage />,
  },
  {
    label: msg("Security"),
    url: "security",
    icon: <ShieldIcon className="size-4" />,
    content: <AccountSecurityPage />,
  },
] as const;

export type T3ConnectAccountPageUrl = (typeof T3_CONNECT_ACCOUNT_PAGES)[number]["url"];

/** Keep portals rendered while the dialog can open; they hold it. */
export function useT3ConnectAccountPage(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const { user } = useCabriCodeAuth();
  const [page, setPage] = useState<T3ConnectAccountPageUrl | null>(null);
  return {
    open: user ? (next = "t3-connect") => setPage(next) : null,
    portals: <AccountDialog page={user ? page : null} onPageChange={setPage} />,
  };
}

function AccountDialog({
  page,
  onPageChange,
}: {
  readonly page: T3ConnectAccountPageUrl | null;
  readonly onPageChange: (page: T3ConnectAccountPageUrl | null) => void;
}) {
  const { user, signOut } = useCabriCodeAuth();
  const gt = useGT();
  const m = useMessages();
  const [signingOut, setSigningOut] = useState(false);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
      onPageChange(null);
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not sign out`,
        description: gt`Check your connection, then try again.`,
      });
    }
    setSigningOut(false);
  };

  return (
    <Dialog open={page !== null} onOpenChange={(open) => (open ? undefined : onPageChange(null))}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{user?.name || gt`Account`}</DialogTitle>
          <DialogDescription>{user?.email}</DialogDescription>
          <ToggleGroup
            aria-label={gt`Account pages`}
            value={page === null ? [] : [page]}
            onValueChange={([next]) => {
              if (next) onPageChange(next as T3ConnectAccountPageUrl);
            }}
          >
            {T3_CONNECT_ACCOUNT_PAGES.map(({ url, label, icon }) => (
              <Toggle key={url} value={url}>
                {icon}
                {m(label)}
              </Toggle>
            ))}
          </ToggleGroup>
        </DialogHeader>
        <DialogPanel>
          {T3_CONNECT_ACCOUNT_PAGES.find(({ url }) => url === page)?.content}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={signingOut} onClick={() => void handleSignOut()}>
            <T>Sign out</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
