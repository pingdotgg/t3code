import { ServerIcon, SmartphoneIcon } from "lucide-react";
import { msg } from "gt-react";
import { type ReactNode } from "react";

import { useCloudAuth } from "../../cloud/openConnectAuth";
import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";

export const T3_CONNECT_ACCOUNT_PAGES = [
  {
    label: msg("Mobile clients"),
    url: "mobile-clients",
    icon: <SmartphoneIcon className="size-4" />,
    content: <MobileClientsUserProfilePage />,
  },
  {
    label: "OpenConnect",
    url: "openconnect",
    icon: <ServerIcon className="size-4" />,
    content: <T3ConnectUserProfilePage />,
  },
] as const;

export type T3ConnectAccountPageUrl = (typeof T3_CONNECT_ACCOUNT_PAGES)[number]["url"];

export function useT3ConnectAccountPage(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const { isSignedIn, openAccount } = useCloudAuth();
  return {
    open: isSignedIn ? (page = "openconnect") => openAccount(page) : null,
    portals: null,
  };
}
