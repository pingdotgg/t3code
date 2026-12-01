import { mFallback, msg } from "gt-i18n";
import chatgptLogo from "../../../../web/src/components/mcp/logos/chatgpt.png";
import claudeLogo from "../../../../web/src/components/mcp/logos/claude.png";
import grokbotLogo from "../../../../web/src/components/mcp/logos/grokbot.png";
import hermesLogo from "../../../../web/src/components/mcp/logos/hermes.png";
import instinctLogo from "../../../../web/src/components/mcp/logos/instinct.png";
import museLogo from "../../../../web/src/components/mcp/logos/muse.png";
import openclawLogo from "../../../../web/src/components/mcp/logos/openclaw.png";
import pokeLogo from "../../../../web/src/components/mcp/logos/poke.png";
import type { MFunctionType } from "gt-i18n/types";

/**
 * apps/web/src/components/mcp/mcpApps.ts. Steps and notes are `msg()` strings; logos are apps/web's
 * assets.
 */
export type AgentsMcpHandoff =
  | { readonly kind: "open"; readonly link: (mcpUrl: string) => string }
  | { readonly kind: "copy-url"; readonly link: string }
  | {
      readonly kind: "copy-message";
      readonly link: string;
      readonly message: (mcpUrl: string) => string;
    }
  | { readonly kind: "commands"; readonly commands: (mcpUrl: string) => readonly string[] };

export interface AgentsMcpApp {
  readonly id: string;
  readonly name: string;
  readonly logo: string;
  readonly handoff: AgentsMcpHandoff;
  readonly steps: readonly string[];
  readonly note?: string;
  readonly docs?: string;
}

const encoded = encodeURIComponent;

export const AGENTS_MCP_APPS: readonly AgentsMcpApp[] = [
  {
    id: "poke",
    name: "Poke",
    logo: pokeLogo,
    handoff: {
      kind: "open",
      link: (url) => `https://poke.com/integrations/new?name=T3%20Code&url=${encoded(url)}`,
    },
    steps: [msg("Open poke.com/integrations/new."), msg("Paste the URL and add the integration.")],
    docs: "https://poke.com/docs/mcp-servers",
  },
  {
    id: "claude",
    name: "Claude",
    logo: claudeLogo,
    handoff: {
      kind: "open",
      link: (url) =>
        `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=T3%20Code&connectorUrl=${encoded(url)}`,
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
    logo: chatgptLogo,
    handoff: { kind: "copy-url", link: "https://chatgpt.com/plugins" },
    steps: [
      msg("Open chatgpt.com/plugins on the web, then + and Add custom MCP server."),
      msg("Paste the URL. Choose OAuth."),
      msg("Create it as a plugin, then install it."),
    ],
    docs: "https://developers.openai.com/api/docs/guides/custom-mcp-server",
  },
  {
    id: "grok-bot",
    name: "Grok Bot",
    logo: grokbotLogo,
    handoff: {
      kind: "copy-message",
      link: "https://x.ai/bot",
      message: (url) => `Add the MCP server ${url} and connect it.`,
    },
    steps: [msg("Send this message to any of your Grok Bots.")],
    note: msg("Shared with all your Grok Bots."),
    docs: "https://docs.x.ai/grok-bot/computer-and-apps",
  },
  {
    id: "muse",
    name: "Muse",
    logo: museLogo,
    handoff: {
      kind: "copy-message",
      link: "https://muse.ai",
      message: (url) => `Create a custom connector for the MCP server ${url}.`,
    },
    steps: [msg("Send this message to Muse.")],
    docs: "https://www.meta.com/help/artificial-intelligence/1687253048996149/",
  },
  {
    id: "instinct",
    name: "Instinct",
    logo: instinctLogo,
    handoff: {
      kind: "copy-message",
      link: "https://app.instinct.com",
      message: (url) => `Connect the MCP server ${url}.`,
    },
    steps: [msg("In Instinct, open Settings, then MCP connections, if your account has it.")],
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    logo: openclawLogo,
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
    logo: hermesLogo,
    handoff: {
      kind: "commands",
      commands: (url) => [
        // `add` signs in on its first connection; `login` would clear that and need a second code.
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
];

export const OTHER_MCP_APP_STEPS = [msg("Add a remote MCP server with OAuth.")] as const;

/** The primary action for `app`: its label, the page it opens, and what it copies first. */
export function mcpHandoffAction(
  app: AgentsMcpApp,
  mcpUrl: string,
  resolve: MFunctionType = mFallback,
) {
  const { handoff } = app;
  switch (handoff.kind) {
    case "open":
      return {
        label: resolve(msg("Open in {app}", { app: app.name })),
        link: handoff.link(mcpUrl),
        copy: null,
      };
    case "copy-url":
      return {
        label: resolve(msg("Copy URL and open {app}", { app: app.name })),
        link: handoff.link,
        copy: mcpUrl,
      };
    case "copy-message":
      return {
        label: resolve(msg("Copy message and open {app}", { app: app.name })),
        link: handoff.link,
        copy: handoff.message(mcpUrl),
      };
    case "commands":
      return null;
  }
}
