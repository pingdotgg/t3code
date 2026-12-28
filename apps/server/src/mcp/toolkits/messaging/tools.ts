import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const MESSAGING_CONTACTS_TOOL = "t3_messaging_contacts";
export const MESSAGING_SEND_TOOL = "t3_messaging_send";
export const MESSAGING_READ_TOOL = "t3_messaging_read";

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
  description: `Find people, DMs and channels in The Hub Messaging, the team chat, to message a teammate. Search by name with \`query\`. When \`ambiguous\` is true, several people match: ask the user which one rather than guessing. Then call ${MESSAGING_SEND_TOOL} with the \`personId\` or \`conversationId\`.`,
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
  .annotate(Tool.Title, "Find Messaging contacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const SendTool = Tool.make(MESSAGING_SEND_TOOL, {
  description: `Send a message in The Hub Messaging as the user, to a person (\`personId\`, opening a DM if needed) or a DM or channel they belong to (\`conversationId\`). Give exactly one. Resolve names with ${MESSAGING_CONTACTS_TOOL} first. Only send what the user asked you to send. The message is labeled as sent by an agent. Returns the message id; read replies with ${MESSAGING_READ_TOOL}.`,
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
  .annotate(Tool.Title, "Send a Messaging message")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const ReadTool = Tool.make(MESSAGING_READ_TOOL, {
  description: `Read recent The Hub Messaging messages in a DM or channel (\`conversationId\`), or the DM with a person (\`personId\`), oldest first. Pass \`afterMessageId\` (such as the id ${MESSAGING_SEND_TOOL} returned) for only newer messages, and \`waitForReplySeconds\` (up to ${MESSAGING_MAX_WAIT_SECONDS}) to wait for someone else to answer.`,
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
  .annotate(Tool.Title, "Read Messaging messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

export const MessagingToolkit = Toolkit.make(ContactsTool, SendTool, ReadTool);
