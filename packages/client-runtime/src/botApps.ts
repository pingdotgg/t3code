/**
 * The bots and AI apps that can connect to Cue over MCP, how each is set up, and which of an
 * environment's sessions belong to one. Web and both mobile apps share it; each has its own logos.
 */
import {
  type AuthClientSession,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import { parseUrl } from "@t3tools/shared/url";
import { type M, mSource, msg } from "gt-i18n";

import type { RelayEnvironmentDiscoveryState } from "./relay/discovery.ts";

export type McpAppId =
  | "openclaw"
  | "hermes-agent"
  | "grok-bot"
  | "muse"
  | "openbot"
  | "poke"
  | "claude"
  | "chatgpt"
  | "gemini"
  | "instinct";

/** How the Connect step hands T3 Code's MCP URL to an app. Every `link` is https. */
export type McpAppHandoff =
  /** Opens the app's add form with T3 Code filled in. */
  | { readonly kind: "open"; readonly link: (mcpUrl: string) => string }
  /** Copies the URL, then opens the page it goes on. */
  | { readonly kind: "copy-url"; readonly link: string }
  /** Copies a message for the app's chat, then opens the app. */
  | {
      readonly kind: "copy-message";
      readonly link: string;
      /**
       * Opens the installed app first, given the message; `link` is the fallback. The desktop
       * app opens only the link shapes `isAppLaunchUrl` in ElectronShell accepts.
       */
      readonly appLink?: (message: string) => string;
      readonly message: (mcpUrl: string) => string;
    }
  /** Commands to run where the app runs. */
  | { readonly kind: "commands"; readonly commands: (mcpUrl: string) => readonly string[] };

export interface McpApp {
  readonly id: McpAppId;
  readonly name: string;
  readonly handoff: McpAppHandoff;
  /** "Set up another way", next to the URL. `msg()` strings. */
  readonly steps: readonly string[];
  /** One line under the primary action. A `msg()` string. */
  readonly note?: string;
  readonly docs?: string;
  /** Kept out of the grid until its sign-in works. */
  readonly hidden?: boolean;
}

const encoded = encodeURIComponent;

export const MCP_APPS: readonly McpApp[] = [
  {
    id: "openclaw",
    name: "OpenClaw",
    handoff: {
      kind: "commands",
      commands: (url) => [
        // Its MCP commands refuse to write while the Gateway runs.
        "openclaw gateway stop",
        `openclaw mcp add t3code --url ${url} --transport streamable-http --auth oauth`,
        "openclaw mcp login t3code",
        "openclaw gateway start",
      ],
    },
    steps: [
      msg("Open the Control UI, then + and Plugins, and choose Add MCP server."),
      msg("Paste the URL, and choose Streamable HTTP and OAuth."),
      msg("Select Sign in for it under Settings → MCP."),
    ],
    docs: "https://docs.openclaw.ai/tools/mcp",
  },
  {
    id: "hermes-agent",
    name: "Hermes Agent",
    handoff: {
      kind: "commands",
      commands: (url) => [
        // `add` signs in on its first connection (30 s by default, too short to get a code);
        // `login` would clear that sign-in and need a second code.
        `hermes mcp add t3code --url ${url} --auth oauth --connect-timeout 315`,
      ],
    },
    steps: [
      msg("Add t3code under mcp_servers in ~/.hermes/config.yaml, with the URL and auth: oauth."),
      msg("Run hermes mcp login t3code."),
    ],
    note: msg("On a remote host, paste the final URL back when asked."),
    docs: "https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp",
  },
  {
    id: "grok-bot",
    name: "Grok Bot",
    // No web chat. The app link prefills the message only into an empty box, so it is copied too.
    handoff: {
      kind: "copy-message",
      link: "https://x.ai/bot",
      appLink: (message) => `grokbot://app/v1/prompt?text=${encoded(message)}`,
      message: (url) => `Add the MCP server ${url} and connect it.`,
    },
    steps: [msg("Send this message to any of your Grok Bots.")],
    note: msg("Shared with all your Grok Bots."),
    docs: "https://docs.x.ai/grok-bot/computer-and-apps",
  },
  {
    id: "muse",
    name: "Muse",
    handoff: {
      kind: "copy-message",
      link: "https://muse.ai",
      message: (url) => `Create a custom connector for the MCP server ${url}.`,
    },
    steps: [msg("Send this message to Muse.")],
    docs: "https://www.meta.com/help/artificial-intelligence/1687253048996149/",
  },
  {
    id: "openbot",
    name: "OpenBot",
    handoff: {
      kind: "copy-message",
      link: "https://open.bot",
      message: (url) => `Add a custom MCP server at ${url}.`,
    },
    steps: [msg("In OpenBot, open Connections, then Add custom MCP, and paste the URL.")],
    docs: "https://github.com/CopilotKit/OpenBot/blob/main/docs/plugins/mcp-by-url.md",
  },
  {
    id: "poke",
    name: "Poke",
    handoff: {
      kind: "open",
      link: (url) => `https://poke.com/integrations/new?name=Cue&url=${encoded(url)}`,
    },
    steps: [msg("Open poke.com/integrations/new."), msg("Paste the URL and add the integration.")],
    docs: "https://poke.com/docs/mcp-servers",
  },
  {
    id: "claude",
    name: "Claude",
    handoff: {
      kind: "open",
      link: (url) =>
        `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Cue&connectorUrl=${encoded(url)}`,
    },
    steps: [
      msg("In Claude, open Customize, then Connectors."),
      msg("Choose Add custom connector and paste the URL."),
      msg("The Free plan allows one custom connector."),
    ],
    docs: "https://claude.com/docs/connectors/building/directory-vs-custom",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    handoff: { kind: "copy-url", link: "https://chatgpt.com/plugins" },
    steps: [
      msg("Open chatgpt.com/plugins on the web, then + and Add custom MCP server."),
      msg("Paste the URL. Choose OAuth."),
      msg("Create it as a plugin, then install it."),
    ],
    docs: "https://developers.openai.com/api/docs/guides/custom-mcp-server",
  },
  {
    id: "gemini",
    name: "Gemini",
    handoff: { kind: "copy-url", link: "https://gemini.google.com/apps" },
    steps: [
      msg("In Gemini, open Settings, then Connected apps."),
      msg("Choose Custom apps, then Add, and paste the URL."),
    ],
    docs: "https://support.google.com/gemini/answer/17209137",
    // Gemini's sign-in and its tool schema checks do not work with T3 Code yet.
    hidden: true,
  },
  {
    id: "instinct",
    name: "Instinct",
    handoff: {
      kind: "copy-message",
      link: "https://app.instinct.com",
      message: (url) => `Connect the MCP server ${url}.`,
    },
    steps: [msg("In Instinct, open Settings, then MCP connections, if your account has it.")],
  },
];

/** The "Something else…" choice: the URL and general steps only. */
export const OTHER_MCP_APP_STEPS = [msg("Add a remote MCP server with OAuth.")] as const;

/**
 * The primary button for `app`: its label, the https page it opens, and what it copies first.
 * Null for apps set up with commands. It never copies the approval code.
 */
export function mcpHandoffAction(app: McpApp, mcpUrl: string, resolve: M = mSource) {
  const { handoff } = app;
  switch (handoff.kind) {
    case "open":
      return {
        label: resolve(msg`Open in ${{ app: app.name }}`),
        link: handoff.link(mcpUrl),
        appLink: null,
        copy: null,
      };
    case "copy-url":
      return {
        label: resolve(msg`Copy URL and open ${{ app: app.name }}`),
        link: handoff.link,
        appLink: null,
        copy: { text: mcpUrl, title: resolve(msg("URL copied")) },
      };
    case "copy-message": {
      const message = handoff.message(mcpUrl);
      return {
        label: resolve(msg`Copy message and open ${{ app: app.name }}`),
        link: handoff.link,
        appLink: handoff.appLink?.(message) ?? null,
        copy: { text: message, title: resolve(msg("Message copied")) },
      };
    }
    case "commands":
      return null;
  }
}

/** Step 1: what `mcpHandoffAction`'s button, or the commands, are for. */
export function mcpHandoffStep(app: McpApp, resolve: M = mSource): string {
  switch (app.handoff.kind) {
    case "open":
      return resolve(msg`Add Cue in ${{ app: app.name }}.`);
    case "copy-url":
      return resolve(msg`Paste this URL in ${{ app: app.name }}.`);
    case "copy-message":
      return resolve(msg`Send this message to ${{ app: app.name }}.`);
    case "commands":
      return resolve(msg`Run these where ${{ app: app.name }} runs.`);
  }
}

/** Step 2, when the sign-in page asks for the access level itself. `app` is null for any other app. */
export const mcpApprovalStep = (app: McpApp | null, resolve: M = mSource): string =>
  app === null
    ? resolve(
        msg(
          "When the app opens the sign-in page, choose what it may do and approve with your Cue Connect account.",
        ),
      )
    : resolve(
        msg`When ${{ app: app.name }} opens the sign-in page, choose what it may do and approve with your Cue Connect account.`,
      );

// The URL ends up in commands people paste into a shell, so only plain DNS names pass.
const TUNNEL_HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * An environment's MCP URL on its T3 Connect tunnel, or null. This machine reports its own
 * tunnel hostname; a saved machine's comes from T3 Connect, and only a tunnel counts there,
 * since a publish-only link registers its local address as `manual`.
 */
export function t3ConnectMcpUrl(input: {
  readonly thisMachine: boolean;
  readonly tunnelHostname: string | undefined;
  readonly relayEndpoint: RelayManagedEndpoint | undefined;
}): string | null {
  const url = input.thisMachine
    ? parseUrl(`https://${input.tunnelHostname ?? ""}`)
    : input.relayEndpoint?.providerKind === "cloudflare_tunnel"
      ? parseUrl(input.relayEndpoint.httpBaseUrl)
      : null;
  return url?.protocol === "https:" && TUNNEL_HOSTNAME.test(url.hostname)
    ? `${url.origin}/mcp`
    : null;
}

/** Whether a phone can hand out a machine's MCP URL, from the account's machine list alone. */
export type RemoteMcpGate =
  | { readonly kind: "sign-in" }
  | { readonly kind: "checking" }
  | { readonly kind: "failed" }
  | { readonly kind: "turn-on" }
  | { readonly kind: "offline" }
  /** The sign-in page cannot ask for the access level, so a code from the computer is needed. */
  | { readonly kind: "on-computer" }
  | { readonly kind: "open"; readonly mcpUrl: string };

export function resolveRemoteMcpGate(input: {
  readonly signedIn: boolean;
  readonly discovery: RelayEnvironmentDiscoveryState;
  readonly environmentId: EnvironmentId;
  readonly hostedApproval: boolean;
}): RemoteMcpGate {
  if (!input.signedIn) return { kind: "sign-in" };
  const { discovery } = input;
  const entry = discovery.environments.get(input.environmentId);
  if (entry === undefined && !discovery.listed) {
    return discovery.offline || discovery.error._tag === "Some"
      ? { kind: "failed" }
      : { kind: "checking" };
  }
  const mcpUrl = t3ConnectMcpUrl({
    thisMachine: false,
    tunnelHostname: undefined,
    relayEndpoint: entry?.environment.endpoint,
  });
  if (mcpUrl === null) return { kind: "turn-on" };
  if (!input.hostedApproval) return { kind: "on-computer" };
  switch (entry?.availability) {
    case "online":
      return { kind: "open", mcpUrl };
    case "offline":
      return { kind: "offline" };
    case "error":
      return { kind: "failed" };
    default:
      return { kind: "checking" };
  }
}

/** Why a phone cannot set a bot up on `environment` yet, and what to do. Null once it can. */
export function remoteMcpGateMessage(
  gate: RemoteMcpGate,
  environment: string,
  resolve: M = mSource,
): { readonly title: string; readonly detail?: string } | null {
  switch (gate.kind) {
    case "open":
      return null;
    case "checking":
      return { title: resolve(msg("Checking Cue Connect…")) };
    case "sign-in":
      return {
        title: resolve(msg("Sign in to Cue Connect")),
        detail: resolve(
          msg`Bots need a public address to reach ${{ environment }}. Cue Connect gives it one.`,
        ),
      };
    case "failed":
      return { title: resolve(msg`Can't check Cue Connect on ${{ environment }}`) };
    case "offline":
      return { title: resolve(msg`${{ environment }}'s Cue Connect is offline`) };
    case "turn-on":
      return {
        title: resolve(msg`Turn on Cue Connect for ${{ environment }}`),
        detail: resolve(msg`Open Bots in Cue on ${{ environment }} to turn it on.`),
      };
    case "on-computer":
      return {
        title: resolve(msg`Connect from ${{ environment }}`),
        detail: resolve(msg`Open Bots in Cue on ${{ environment }} to finish there.`),
      };
  }
}

export type ConnectedBotAccess = "read-only" | "work" | "full-access";

export interface ConnectedBot {
  readonly sessionId: AuthClientSession["sessionId"];
  readonly name: string;
  /** The known app this is, for its logo; null for any other MCP client. */
  readonly app: McpApp | null;
  readonly access: ConnectedBotAccess;
  readonly connectedAt: AuthClientSession["issuedAt"];
  /** Null until it first uses Cue after connecting. */
  readonly lastUsedAt: AuthClientSession["lastConnectedAt"];
}

/** The subject of every `/mcp` session. The server's CLI and linked machines use it too. */
const MCP_CLIENT_SUBJECT = "mcp-client";
const LINKED_MACHINE_PREFIX = "Cue · ";
const THREAD_CLI_LABEL = "cue thread cli";

const botAppFor = (label: string): McpApp | null => {
  const words = label.toLowerCase().split(/[^a-z0-9]+/);
  return MCP_APPS.find((app) => words.includes(app.id.split("-")[0]!)) ?? null;
};

/** The bots signed in to an environment, most recently used first. */
export function connectedBots(
  sessions: ReadonlyArray<AuthClientSession>,
): ReadonlyArray<ConnectedBot> {
  const usedAt = (bot: ConnectedBot) => (bot.lastUsedAt ?? bot.connectedAt).epochMilliseconds;
  const bots = sessions.flatMap((session): Array<ConnectedBot> => {
    const label = session.client.label ?? "";
    if (
      session.subject !== MCP_CLIENT_SUBJECT ||
      label === THREAD_CLI_LABEL ||
      label.startsWith(LINKED_MACHINE_PREFIX)
    ) {
      return [];
    }
    const app = botAppFor(label);
    const scopes = session.permissions ?? session.scopes;
    return [
      {
        sessionId: session.sessionId,
        name: app?.name ?? (label || "MCP client"),
        app,
        access: !scopes.includes(AuthOrchestrationOperateScope)
          ? "read-only"
          : scopes.includes(AuthSettingsWriteScope)
            ? "full-access"
            : "work",
        connectedAt: session.issuedAt,
        lastUsedAt: session.lastConnectedAt,
      },
    ];
  });
  return bots.sort((left, right) => usedAt(right) - usedAt(left));
}

const ACTIVE_WITHIN_MS = 60 * 60_000;

export const botRecentlyActive = (bot: ConnectedBot, now: number): boolean =>
  bot.lastUsedAt !== null && now - bot.lastUsedAt.epochMilliseconds < ACTIVE_WITHIN_MS;

export const CONNECTED_BOT_ACCESS_LABELS: Record<ConnectedBotAccess, string> = {
  "read-only": msg("Read only"),
  work: msg("Can start work"),
  "full-access": msg("Full access"),
};
