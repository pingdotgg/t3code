import type { SlackNotConnectedReason } from "@t3tools/contracts";
import { useGT } from "gt-react";

const COMMAND_SLOT = "\uE000";

export function SlackNotConnectedSentence({
  reason,
  command,
  pointsToSettings = false,
}: {
  readonly reason: SlackNotConnectedReason;
  readonly command: string;
  readonly pointsToSettings?: boolean;
}) {
  const gt = useGT();
  switch (reason) {
    case "missing-tool":
      return (
        <>
          {pointsToSettings
            ? gt(
                "Install the MCP gateway CLI on the server's machine, or set its command in Settings.",
              )
            : gt("Install the MCP gateway CLI on the server's machine, or set its command.")}
        </>
      );
    case "unauthenticated": {
      // The slot keeps the command's place in each language's word order, so it can render as code.
      const [before = "", after = ""] = gt("Run {command} on the server's machine.", {
        command: COMMAND_SLOT,
      }).split(COMMAND_SLOT);
      return (
        <>
          {before}
          <code className="font-mono">{`${command} auth login`}</code>
          {after}
        </>
      );
    }
    case "no-slack":
      return <>{gt("The gateway account has no Slack access.")}</>;
    case "unavailable":
      return <>{gt("Slack can't be reached right now.")}</>;
  }
}
