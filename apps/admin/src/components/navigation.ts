import {
  Building2Icon,
  CircleDotIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  MessagesSquareIcon,
  MonitorIcon,
  ScrollTextIcon,
  ShieldCheckIcon,
  UsersIcon,
} from "lucide-react";

import { useAdmin } from "../lib/admin";

/** `keywords` are what else someone may type to find the page. */
const PAGES = [
  { to: "/", label: "Overview", icon: LayoutDashboardIcon, keywords: "home dashboard" },
  {
    to: "/organizations",
    label: "Organizations",
    icon: Building2Icon,
    keywords: "members roles invitations suspend",
  },
  {
    to: "/environments",
    label: "Environments",
    icon: MonitorIcon,
    keywords: "machines tunnels access grants",
  },
  {
    to: "/shared-threads",
    label: "Shared threads",
    icon: MessagesSquareIcon,
    keywords: "conversations links",
  },
  {
    to: "/issues",
    label: "Issues",
    icon: CircleDotIcon,
    keywords: "scopes workflow labels templates",
  },
  {
    to: "/policies",
    label: "Policies",
    icon: ShieldCheckIcon,
    keywords: "managed policy rules mdm signing keys deploy",
  },
  {
    to: "/users",
    label: "Users",
    icon: UsersIcon,
    keywords: "accounts ban password sessions",
    superadminOnly: true,
  },
  {
    to: "/sso",
    label: "Single sign-on",
    icon: KeyRoundIcon,
    keywords: "sso oidc openid providers",
    superadminOnly: true,
  },
  { to: "/audit-logs", label: "Audit logs", icon: ScrollTextIcon, keywords: "history events" },
] as const;

/** The pages the signed-in admin may open. */
export function usePages() {
  const { isSuperadmin } = useAdmin();
  return PAGES.filter((page) => isSuperadmin || !("superadminOnly" in page));
}
