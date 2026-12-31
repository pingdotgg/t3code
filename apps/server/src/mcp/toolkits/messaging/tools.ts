import { PingChannelRules, PingSetEmoji } from "@t3tools/contracts/pingAdmin";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TeamRelayChatSearchInput } from "@t3tools/contracts/teamRelayChat";
import { PingFileCategory } from "@t3tools/contracts/pingFiles";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { ScheduleInput, ScheduleResult } from "./schedule.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PingState from "../../../teamRelay/ping/PingState.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const MESSAGING_CONTACTS_TOOL = "t3_messaging_contacts";
export const MESSAGING_SEND_TOOL = "t3_messaging_send";
export const MESSAGING_ADMIN_TOOL = "t3_messaging_admin";
export const MESSAGING_SEARCH_TOOL = "t3_messaging_search";
export const MESSAGING_INBOX_TOOL = "t3_messaging_inbox";
export const MESSAGING_READ_TOOL = "t3_messaging_read";
export const MESSAGING_FILES_TOOL = "t3_messaging_files";
export const MESSAGING_PINS_TOOL = "t3_messaging_pins";
export const MESSAGING_BOOKMARKS_TOOL = "t3_messaging_bookmarks";

/** One message an agent may send; people write longer ones themselves. */
export const MESSAGING_MAX_TEXT_LENGTH = 4_000;
const MESSAGING_MAX_WAIT_SECONDS = 120;
const MESSAGING_MAX_READ = 50;

const PersonId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).annotate({
  description: `A person's id from ${MESSAGING_CONTACTS_TOOL}.`,
});
const ConversationId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/)).annotate({
  description: `A DM or channel id from ${MESSAGING_CONTACTS_TOOL}.`,
});
const ConversationKind = Schema.Literals(["dm", "public", "private"]);

const Person = Schema.Struct({
  personId: PersonId,
  displayName: Schema.String,
  bot: Schema.optionalKey(Schema.Literal(true)),
  /** The existing one-to-one DM with this person, if there is one. */
  dmConversationId: Schema.optionalKey(ConversationId),
});

const Conversation = Schema.Struct({
  conversationId: ConversationId,
  name: Schema.String,
  kind: ConversationKind,
  /** Other members' names; the caller is left out. */
  members: Schema.Array(Schema.String),
});

const ReadMessage = Schema.Struct({
  id: Schema.String,
  authorId: PersonId,
  authorName: Schema.String,
  fromMe: Schema.Boolean,
  sentAt: Schema.String,
  text: Schema.String,
  sentByAgent: Schema.optionalKey(Schema.Literal(true)),
  edited: Schema.optionalKey(Schema.Literal(true)),
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  BotThreads.BotThreads,
  TeamRelayChat.TeamRelayChat,
];

const ContactsTool = Tool.make(MESSAGING_CONTACTS_TOOL, {
  description: `Find people, DMs and channels in Ping, The Hub's team chat, to message a teammate. Search by name with \`query\`. When \`ambiguous\` is true, several people match: ask the user which one rather than guessing. Then call ${MESSAGING_SEND_TOOL} with the \`personId\` or \`conversationId\`.`,
  parameters: Schema.Struct({
    query: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(100)).annotate({
        description: "Part of a person's name or a channel name. Omit to list everything.",
      }),
    ),
  }),
  success: Schema.Struct({
    me: Schema.Struct({ personId: PersonId, displayName: Schema.String }),
    people: Schema.Array(Person),
    conversations: Schema.Array(Conversation),
    ambiguous: Schema.Boolean,
    note: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Find Ping contacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const SendTool = Tool.make(MESSAGING_SEND_TOOL, {
  description: `Send a message in Ping (The Hub's team chat) as the user, to a person (\`personId\`, opening a DM if needed) or a DM or channel they belong to (\`conversationId\`). Give exactly one. Resolve names with ${MESSAGING_CONTACTS_TOOL} first. Only send what the user asked you to send. The message is labeled as sent by an agent. Returns the message id; read replies with ${MESSAGING_READ_TOOL}.`,
  parameters: Schema.Struct({
    personId: Schema.optionalKey(PersonId),
    conversationId: Schema.optionalKey(ConversationId),
    text: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MESSAGING_MAX_TEXT_LENGTH),
    ).annotate({ description: "The message, in Markdown." }),
  }),
  success: Schema.Struct({
    messageId: Schema.String,
    conversationId: ConversationId,
    recipient: Schema.String,
    sentAt: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Send a Ping message")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const SearchTool = Tool.make(MESSAGING_SEARCH_TOOL, {
  description:
    "Search readable Ping channels and standard DMs, newest first. Use plain words (empty for filters only), groupIds and authors from t3_messaging_contacts, inclusive Unix seconds for since/until, thread for replies. Partial results may omit older matches.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMaxLength(256)),
    groupIds: TeamRelayChatSearchInput.fields.groupIds,
    authors: TeamRelayChatSearchInput.fields.authors,
    since: TeamRelayChatSearchInput.fields.since,
    until: TeamRelayChatSearchInput.fields.until,
    has: TeamRelayChatSearchInput.fields.has,
    thread: TeamRelayChatSearchInput.fields.thread,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MESSAGING_MAX_READ })),
    ),
  }),
  success: Schema.Struct({
    hits: Schema.Array(Schema.Struct({ ...ReadMessage.fields, conversationId: ConversationId })),
    partial: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Search Ping messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingSearchOn);

const ReadTool = Tool.make(MESSAGING_READ_TOOL, {
  description: `Read recent Ping messages in a DM or channel (\`conversationId\`), or the DM with a person (\`personId\`), oldest first. Pass \`afterMessageId\` (such as the id ${MESSAGING_SEND_TOOL} returned) for only newer messages, and \`waitForReplySeconds\` (up to ${MESSAGING_MAX_WAIT_SECONDS}) to wait for someone else to answer.`,
  parameters: Schema.Struct({
    personId: Schema.optionalKey(PersonId),
    conversationId: Schema.optionalKey(ConversationId),
    limit: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(MESSAGING_MAX_READ),
      ),
    ),
    afterMessageId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    waitForReplySeconds: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(MESSAGING_MAX_WAIT_SECONDS),
      ),
    ),
  }),
  success: Schema.Struct({
    conversationId: Schema.optionalKey(ConversationId),
    messages: Schema.Array(ReadMessage),
    hasMore: Schema.Boolean,
    timedOut: Schema.optionalKey(Schema.Boolean),
    note: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Read Ping messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const FilesTool = Tool.make(MESSAGING_FILES_TOOL, {
  description: `List or search files shared in Ping (or links in one conversation when \`kind\` is \`"links"\`). Requires the Ping \`files\` Labs flag. Omit \`conversationId\` to search files across every readable channel and DM.`,
  parameters: Schema.Struct({
    kind: Schema.optionalKey(Schema.Literals(["files", "links"])),
    conversationId: Schema.optionalKey(ConversationId),
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    category: Schema.optionalKey(PingFileCategory),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
    ),
  }),
  success: Schema.Struct({
    files: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          sha256: Schema.String,
          name: Schema.String,
          mime: Schema.String,
          size: Schema.Number,
          category: PingFileCategory,
          conversationId: ConversationId,
          messageId: Schema.String,
          authorName: Schema.String,
          sentAt: Schema.String,
        }),
      ),
    ),
    links: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          url: Schema.String,
          host: Schema.String,
          label: Schema.optionalKey(Schema.String),
          conversationId: ConversationId,
          messageId: Schema.String,
          authorName: Schema.String,
          sentAt: Schema.String,
          excerpt: Schema.String,
        }),
      ),
    ),
    hasMore: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List Ping files or links")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingFilesOn);

const PinsTool = Tool.make(MESSAGING_PINS_TOOL, {
  description: `List pinned messages in a Ping channel or DM, or pin/unpin a message when \`messageId\` and \`pinned\` are given. Requires the Ping \`files\` Labs flag and relay kind 39010 support.`,
  parameters: Schema.Struct({
    conversationId: ConversationId,
    messageId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
    pinned: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    conversationId: ConversationId,
    pins: Schema.Array(Schema.String),
    messages: Schema.optionalKey(Schema.Array(ReadMessage)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List or change Ping channel pins")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingFilesOn);

const BookmarksTool = Tool.make(MESSAGING_BOOKMARKS_TOOL, {
  description: `List bookmarks and bookmark folders in a Ping channel or DM, or add/remove one. Requires the Ping \`files\` Labs flag.`,
  parameters: Schema.Struct({
    conversationId: ConversationId,
    action: Schema.optionalKey(
      Schema.Literals(["list", "add_bookmark", "remove_bookmark", "add_folder", "remove_folder"]),
    ),
    id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/))),
    url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
    emoji: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
    folderId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/))),
  }),
  success: Schema.Struct({
    conversationId: ConversationId,
    bookmarks: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        url: Schema.String,
        title: Schema.String,
        emoji: Schema.optionalKey(Schema.String),
        folderId: Schema.optionalKey(Schema.String),
      }),
    ),
    folders: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        emoji: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List or manage Ping channel bookmarks")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingFilesOn);

const AdminTool = Tool.make(MESSAGING_ADMIN_TOOL, {
  description:
    "Change Ping only when the user asks. Use a channel's conversationId from t3_messaging_contacts as groupId. Channel admins set posting and group mention permissions. Org admins archive or restore channels and manage custom emoji. For setEmoji supply a raster image up to 256 KiB, or null to remove the name.",
  parameters: Schema.Struct({
    action: Schema.Union([
      PingChannelRules,
      PingSetEmoji,
      Schema.TaggedStruct("restoreChannel", { groupId: ConversationId }),
      Schema.TaggedStruct("archiveChannel", { groupId: ConversationId }),
    ]),
  }),
  success: Schema.Struct({ updated: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Manage Ping channels and emoji")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingAdminOn);

const InboxMessage = Schema.Struct({
  conversationId: ConversationId,
  authorName: Schema.String,
  at: Schema.Number,
  text: Schema.String,
  read: Schema.Boolean,
});
const ThreadMessage = Schema.Struct({ ...InboxMessage.fields, rootId: Schema.String });
const InboxTool = Tool.make(MESSAGING_INBOX_TOOL, {
  description:
    "Ping activity or followed threads from the last 30 days, with names, read status and IDs (default 10). Only on request: follow/unfollow by conversationId and rootId, read/unread by itemId, readAll marks all Activity read across filters. Returns the updated view without reminders or confidential DMs.",
  parameters: Schema.Struct({
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MESSAGING_MAX_READ })),
    ),
    action: Schema.Literals([
      "activity",
      "threads",
      "follow",
      "unfollow",
      "read",
      "unread",
      "readAll",
    ]),
    conversationId: Schema.optionalKey(ConversationId),
    rootId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
    itemId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  }),
  success: Schema.Struct({
    activity: Schema.Array(
      Schema.Struct({
        ...InboxMessage.fields,
        itemId: Schema.String,
        kind: Schema.String,
        rootId: Schema.optionalKey(Schema.String),
        reaction: Schema.optionalKey(Schema.String),
      }),
    ),
    threads: Schema.Array(
      Schema.Struct({
        ...ThreadMessage.fields,
        replyCount: Schema.Number,
        unreadCount: Schema.Number,
        replies: Schema.Array(ThreadMessage),
      }),
    ),
    hasMore: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies, PingState.PingState],
})
  .annotate(Tool.Title, "Manage Ping activity and threads")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingInboxOn);

export const MESSAGING_SCHEDULE_TOOL = "t3_messaging_schedule";
const ScheduleTool = Tool.make(MESSAGING_SCHEDULE_TOOL, {
  description:
    "Create, list or cancel Ping scheduled messages or personal reminders. Create with text and at (epoch milliseconds). Messages also need a joined conversationId from t3_messaging_contacts. Schedule only what the user requested. This computer sends when running, late if offline. Cancel by id on the sending computer.",
  parameters: ScheduleInput,
  success: ScheduleResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies, PingState.PingState],
})
  .annotate(Tool.Title, "Manage Ping schedules")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhilePingScheduleOn);

export const MessagingToolkit = Toolkit.make(
  ContactsTool,
  SendTool,
  ReadTool,
  SearchTool,
  FilesTool,
  PinsTool,
  BookmarksTool,
  AdminTool,
  InboxTool,
  ScheduleTool,
);
