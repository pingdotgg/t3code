import chatgptLogo from "./logos/chatgpt.png";
import claudeLogo from "./logos/claude.png";
import geminiLogo from "./logos/gemini.png";
import grokBotLogo from "./logos/grokbot.png";
import hermesLogo from "./logos/hermes.png";
import instinctLogo from "./logos/instinct.png";
import museLogo from "./logos/muse.png";
import openBotLogo from "./logos/openbot.png";
import openClawLogo from "./logos/openclaw.png";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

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
  readonly id: string;
  readonly name: string;
  readonly logo: string;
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
    id: "openbot",
    name: "OpenBot",
    logo: openBotLogo,
    handoff: {
      kind: "open",
      link: (url) =>
        `https://openbot.run/mcp/install?name=t3code&config=${encoded(btoa(JSON.stringify({ type: "http", url })))}`,
    },
    steps: [
      msg("In OpenBot, open Marketplace, then Apps, and choose Add custom."),
      msg("Choose Streamable HTTP, name the server t3code, and paste the URL."),
      msg("Save the server, then sign in."),
    ],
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
    logo: grokBotLogo,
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
    id: "gemini",
    name: "Gemini",
    logo: geminiLogo,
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
    logo: openClawLogo,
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
];

/** The "Something else…" choice: the URL and general steps only. */
export const OTHER_MCP_APP_STEPS = [msg("Add a remote MCP server with OAuth.")] as const;

/**
 * The primary button for `app`: its label, the https page it opens, and what it copies first.
 * Null for apps set up with commands. It never copies the approval code.
 */
export function mcpHandoffAction(app: McpApp, mcpUrl: string, resolve: MessageResolver = mSource) {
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
