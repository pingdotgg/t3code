import { APP_BASE_NAME } from "~/branding";
import type { ProviderDriverKind } from "@t3tools/contracts";
import { T, Var } from "gt-react";

/** What turning on usage access lets T3 Code read for this agent. Keep in step with its usage reader. */
export function UsageAccessReads({ driver }: { readonly driver: ProviderDriverKind }) {
  switch (driver) {
    case "claudeAgent":
      return (
        <T>
          Reads its session history, and its sign-in to match limits to your account and ask
          Anthropic for your reset credits.
        </T>
      );
    case "opencode":
      return <T>Reads its usage database, and its Go key to ask OpenCode for your Go limits.</T>;
    case "antigravity":
      return <T>Reads its conversation history, and its sign-in to ask Google for your limits.</T>;
    case "cursor":
      return (
        <T>
          Asks Grok Build for your account's usage, using the API key you gave{" "}
          <Var>{APP_BASE_NAME}</Var>.
        </T>
      );
    default:
      return <T>Reads its session history.</T>;
  }
}
