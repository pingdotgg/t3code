import { useAuth, useClerk } from "@clerk/react";
import { isUiSurfaceVisible, type ManagedPolicyUi, type UiSurface } from "@t3tools/contracts";
import { MessageSquareIcon, ServerIcon, SmartphoneIcon } from "lucide-react";
import { msg, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";

import { usePrimaryUiSurfaces } from "../../uiSurfaces";
import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage";
import { T3ChatUserProfilePage } from "./T3ChatUserProfilePage";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";

export const T3_CONNECT_ACCOUNT_PAGES = [
  {
    label: msg("Mobile clients"),
    url: "mobile-clients",
    surface: "mobileClients" satisfies UiSurface,
    icon: <SmartphoneIcon className="size-4" />,
    content: <MobileClientsUserProfilePage />,
  },
  {
    label: "T3 Connect",
    url: "t3-connect",
    surface: "connect" satisfies UiSurface,
    icon: <ServerIcon className="size-4" />,
    content: <T3ConnectUserProfilePage />,
  },
  {
    label: "T3 Chat",
    url: "t3-chat",
    surface: "t3Chat" satisfies UiSurface,
    icon: <MessageSquareIcon className="size-4" />,
    content: <T3ChatUserProfilePage />,
  },
] as const;

export type T3ConnectAccountPageUrl = (typeof T3_CONNECT_ACCOUNT_PAGES)[number]["url"];

export function visibleT3ConnectAccountPages(ui: ManagedPolicyUi | undefined) {
  return T3_CONNECT_ACCOUNT_PAGES.filter((page) => isUiSurfaceVisible(ui, page.surface));
}

type PortalTargets = Readonly<Record<string, HTMLDivElement | undefined>>;

/** Keep portals rendered while the modal can open; Clerk owns the custom-page DOM nodes. */
export function useT3ConnectAccountPage(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const clerk = useClerk();
  const { isSignedIn } = useAuth();
  const { visible } = usePrimaryUiSurfaces();
  const m = useMessages();
  const [targets, setTargets] = useState<PortalTargets>({});
  const visiblePages = T3_CONNECT_ACCOUNT_PAGES.filter((page) => visible(page.surface));

  const open = (page: T3ConnectAccountPageUrl = "t3-connect") => {
    const first = visiblePages[0];
    if (first === undefined) return;
    const startPage = visiblePages.some((candidate) => candidate.url === page) ? page : first.url;
    const setTarget = (key: string, element: HTMLDivElement | undefined) =>
      setTargets((current) => ({ ...current, [key]: element }));
    clerk.openUserProfile({
      __experimental_startPath: `/${startPage}`,
      customPages: visiblePages.map((entry) => ({
        label: m(entry.label),
        url: entry.url,
        mount: (element: HTMLDivElement) => setTarget(`content:${entry.url}`, element),
        unmount: () => setTarget(`content:${entry.url}`, undefined),
        mountIcon: (element: HTMLDivElement) => setTarget(`icon:${entry.url}`, element),
        unmountIcon: () => setTarget(`icon:${entry.url}`, undefined),
      })),
    });
  };

  const portals = visiblePages.flatMap((page) => {
    const content = targets[`content:${page.url}`];
    const icon = targets[`icon:${page.url}`];
    return [
      content ? createPortal(page.content, content, `content:${page.url}`) : null,
      icon ? createPortal(page.icon, icon, `icon:${page.url}`) : null,
    ];
  });

  return { open: isSignedIn && visiblePages.length > 0 ? open : null, portals };
}
