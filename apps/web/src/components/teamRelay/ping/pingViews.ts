import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import type { PingFeature } from "@t3tools/contracts/pingFeatures";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { LinkProps } from "@tanstack/react-router";
import { msg } from "gt-react";
import {
  UsersIcon,
  BellIcon,
  FolderIcon,
  BookmarkIcon,
  SendIcon,
  MessageSquareTextIcon,
  type LucideIcon,
} from "lucide-react";

/** A page of its own in Ping, listed above the conversations while its flag is on. */
interface PingView {
  readonly id: string;
  readonly feature: PingFeature;
  readonly icon: LucideIcon;
  /** A `msg()` string. */
  readonly label: string;
  /** Its route under `/ping`. */
  readonly to: NonNullable<LinkProps["to"]>;
  /** The sidebar shortcut that leaves its place to this page, so nothing is listed twice. */
  readonly replaces?: PingShortcut;
}
export type PingShortcut = "unread" | "mentions" | "threads" | "drafts" | "saved";

/** In sidebar order. A view's package adds its entry here with its route file. */
const PING_VIEWS: ReadonlyArray<PingView> = [
  {
    id: "activity",
    feature: "activity",
    icon: BellIcon,
    label: msg("Activity"),
    to: "/ping/activity",
    replaces: "mentions",
  },
  {
    id: "threads",
    feature: "threads",
    icon: MessageSquareTextIcon,
    label: msg("Threads"),
    to: "/ping/threads",
    replaces: "threads",
  },
  {
    id: "later",
    feature: "later",
    label: msg("Later"),
    to: "/ping/later",
    icon: BookmarkIcon,
    replaces: "saved",
  },
  {
    id: "drafts",
    feature: "drafts",
    label: msg("Drafts & sent"),
    to: "/ping/drafts",
    icon: SendIcon,
    replaces: "drafts",
  },
  {
    id: "directory",
    feature: "directory",
    icon: UsersIcon,
    label: msg("People directory"),
    to: "/ping/directory",
  },
  {
    id: "files",
    feature: "files",
    icon: FolderIcon,
    label: msg("Files"),
    to: "/ping/files",
  },
];

/** The pages to list for this computer, and the shortcuts they replace. */
export const pingViewsOn = (
  config: Pick<ServerConfig, "settings"> | null | undefined,
  all: ReadonlyArray<PingView> = PING_VIEWS,
) => {
  const views = all.filter(
    (view) =>
      isPingFeatureOn(config, view.feature) ||
      (view.id === "drafts" && isPingFeatureOn(config, "scheduledSend")),
  );
  return {
    views,
    replaced: new Set(views.flatMap(({ replaces }) => (replaces ? [replaces] : []))),
  };
};
