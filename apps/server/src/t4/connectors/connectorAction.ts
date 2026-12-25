import type { Connector, ConnectorTool } from "@t3tools/contracts/connectors";

import {
  argList,
  googleToolReachesOthers,
  headerLine,
} from "../../connectors/google/googleTools.ts";

/** Who a connector tool's work reaches: no one, only the account's owner, or other people. */
export type ConnectorReach = "read" | "own" | "others";

export interface ConnectorAction {
  readonly reach: ConnectorReach;
  /** One line, such as "Send an email to dana@example.com". */
  readonly summary: string;
  /** All of what happens, as the owner reads it before they approve. */
  readonly preview: string;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const line = (value: unknown) => headerLine(text(value));
const people = (args: Record<string, unknown>, key: string) =>
  argList(args, key).map(headerLine).join(", ");

/** `Label: value` lines for what is there, then the long text on its own. */
const lines = (fields: ReadonlyArray<readonly [string, string]>, body: string) =>
  [
    fields.flatMap(([label, value]) => (value === "" ? [] : [`${label}: ${value}`])).join("\n"),
    body,
  ]
    .filter((part) => part !== "")
    .join("\n\n");

/** What a Google tool that writes does, in full: every argument it uses is in here. */
const googleWrite = (email: string, tool: string, args: Record<string, unknown>) => {
  switch (tool) {
    case "gmail_send":
    case "gmail_draft": {
      const to = people(args, "to");
      return {
        summary: `${tool === "gmail_send" ? "Send an email" : "Save a draft"} to ${to || "no one"}`,
        preview: lines(
          [
            ["From", email],
            ["To", to],
            ["Cc", people(args, "cc")],
            ["Subject", line(args.subject)],
            ["Reply", text(args.threadId) === "" ? "" : "in an existing conversation"],
          ],
          text(args.body),
        ),
      };
    }
    case "calendar_create_event": {
      const guests = people(args, "attendees");
      return {
        summary: guests === "" ? `Add "${line(args.summary)}"` : `Invite ${guests}`,
        preview: lines(
          [
            ["Calendar", email],
            ["Event", line(args.summary)],
            ["Starts", line(args.start)],
            ["Ends", line(args.end)],
            ["Where", line(args.location)],
            ["Guests", guests],
          ],
          text(args.description),
        ),
      };
    }
    default:
      return undefined;
  }
};

/** Says what a call does in words, from the call alone: the same call always reads the same. */
export function describeConnectorAction(input: {
  readonly connector: Pick<Connector, "name" | "source">;
  readonly tool: Pick<ConnectorTool, "name" | "readOnly">;
  readonly args: Record<string, unknown>;
}): ConnectorAction {
  const {
    connector: { name, source },
    tool,
    args,
  } = input;
  const own = source._tag === "google" && !googleToolReachesOthers(tool.name, args);
  return {
    reach: tool.readOnly ? "read" : own ? "own" : "others",
    ...((source._tag === "google" ? googleWrite(source.email, tool.name, args) : undefined) ?? {
      summary: `Use ${tool.name} in ${name}`,
      preview: JSON.stringify(args, null, 2),
    }),
  };
}
