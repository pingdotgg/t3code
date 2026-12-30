import {
  BarChart3Icon,
  BookOpenIcon,
  BoxIcon,
  Building2Icon,
  CircleDotIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  MessagesSquareIcon,
  MonitorIcon,
  PaletteIcon,
  PlugIcon,
  ScrollTextIcon,
  ShieldCheckIcon,
  UsersIcon,
} from "lucide-react";

import { useAdmin } from "../lib/admin";

/** `keywords` are what else someone may type to find the page. */
const PAGES = [
  { to: "/", label: "Overview", icon: LayoutDashboardIcon, keywords: "home dashboard" },
  {
    to: "/analytics",
    label: "Analytics",
    icon: BarChart3Icon,
    keywords: "usage adoption seats tokens cost spend models export csv json",
  },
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
    to: "/appearance",
    label: "Appearance",
    icon: PaletteIcon,
    keywords: "themes colors branding dark light vs code import layout models defaults picker",
  },
  {
    to: "/skills",
    label: "Skills",
    icon: BookOpenIcon,
    keywords: "prompts prompt library agent profiles teams share",
  },
  {
    to: "/sandboxes",
    label: "Sandboxes",
    icon: BoxIcon,
    keywords: "ephemeral templates instances provisioner webhook launch stop quota",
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
    keywords: "sso oidc openid providers scim provisioning directory okta entra",
  },
  {
    to: "/audit-logs",
    label: "Audit logs",
    icon: ScrollTextIcon,
    keywords: "history events export csv json",
  },
  {
    to: "/integrations",
    label: "Integrations",
    icon: PlugIcon,
    keywords: "webhooks siem compliance api tokens deliveries mint keys rotate",
  },
] as const;

/** The pages the signed-in admin may open. */
export function usePages() {
  const { isSuperadmin } = useAdmin();
  return PAGES.filter((page) => isSuperadmin || !("superadminOnly" in page));
}
