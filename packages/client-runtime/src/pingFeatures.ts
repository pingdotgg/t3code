import { PING_FEATURES, type PingFeature } from "@t3tools/contracts/pingFeatures";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";

/** Whether a Ping 0.5.0 feature is on, on the computer this config came from. */
export function isPingFeatureOn(
  config: Pick<ServerConfig, "settings"> | null | undefined,
  feature: PingFeature,
): boolean {
  return config?.settings.pingFeatures[feature] === true;
}

export const pingFeaturesTitle = msg("Ping");

const COPY: Record<PingFeature, { readonly title: string; readonly description: string }> = {
  sidebar: {
    title: msg("Sidebar sections"),
    description: msg(
      "Group conversations into your own sections, star them and hide inactive ones.",
    ),
  },
  activity: {
    title: msg("Activity"),
    description: msg("See mentions, reactions, replies and invites in one place."),
  },
  threads: {
    title: msg("Threads"),
    description: msg("Follow threads and see their unread replies together."),
  },
  later: {
    title: msg("Later"),
    description: msg("Save messages to come back to, with reminders."),
  },
  drafts: {
    title: msg("Synced drafts"),
    description: msg("Keep unsent messages on all your computers. Confidential drafts stay put."),
  },
  scheduledSend: {
    title: msg("Scheduled messages"),
    description: msg("Write now and send later. This computer must be on when it's time."),
  },
  slashCommands: {
    title: msg("Slash commands"),
    description: msg("Type / in the message box to run a command."),
  },
  mentions: {
    title: msg("Group mentions"),
    description: msg("Mention everyone in a channel, or a user group."),
  },
  files: {
    title: msg("Files and links"),
    description: msg("Browse shared files and links, and add bookmarks to a channel."),
  },
  linkPreviews: {
    title: msg("Link previews"),
    description: msg("Show a page's title and picture under a link. This computer fetches them."),
  },
  search: {
    title: msg("Search filters"),
    description: msg("Narrow search by person, place, date and type."),
  },
  directory: {
    title: msg("People directory"),
    description: msg("Browse everyone by department and title."),
  },
  notifications: {
    title: msg("Notification schedule and keywords"),
    description: msg("Choose when Ping notifies you, pause it, and get notified about words."),
  },
  shortcuts: {
    title: msg("Keyboard shortcuts"),
    description: msg("Move between conversations and unread messages from the keyboard."),
  },
  summaries: {
    title: msg("Summaries"),
    description: msg("Have a model sum up a channel or thread. Never confidential messages."),
  },
  emoji: {
    title: msg("Custom emoji"),
    description: msg("Use emoji your organization uploads."),
  },
  channelAdmin: {
    title: msg("Channel controls"),
    description: msg("Restore archived channels and choose who can post."),
  },
  webhooks: {
    title: msg("Incoming webhooks"),
    description: msg("Let other apps post into a channel."),
  },
  messageActions: {
    title: msg("Message buttons"),
    description: msg("Let bots put buttons under their messages."),
  },
  huddles: {
    title: msg("Huddles"),
    description: msg("Talk, share video and share your screen in a conversation."),
  },
};

/** Not built yet, so Labs doesn't offer them. Each package takes its own out when it lands. */
const NOT_BUILT: ReadonlySet<PingFeature> = new Set([
  "later",
  "drafts",
  "scheduledSend",
  "linkPreviews",
  "search",
  "directory",
  "notifications",
  "summaries",
  "huddles",
]);

/** Every Ping switch in Labs, in order. */
export const PING_FEATURE_SWITCHES = PING_FEATURES.filter((feature) => !NOT_BUILT.has(feature)).map(
  (feature) => ({ feature, ...COPY[feature] }),
);
