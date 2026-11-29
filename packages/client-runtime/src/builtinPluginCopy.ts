import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** English matches `BUILTIN_PLUGIN_MANIFESTS` in contracts, which the server and agents read. */
const COPY: Record<string, { readonly description: string; readonly whenDisabled: string }> = {
  "t3.chat": {
    description: msg(
      "The conversation view where you read a thread, write prompts and start new threads.",
    ),
    whenDisabled: msg(
      "Threads open without their conversation or composer, so this client cannot read or send messages. Agents keep running and threads stay saved.",
    ),
  },
  "t3.markdown": {
    description: msg(
      "Renders formatted text, code blocks, links and media in messages, plans, pull requests and file previews.",
    ),
    whenDisabled: msg(
      "Message and plan text is no longer shown in threads, pull requests and file previews until you turn it back on or a plugin replaces it. Your threads are not changed.",
    ),
  },
  "t3.sidebar": {
    description: msg("The project and thread sidebar, and the navigation list in Settings."),
    whenDisabled: msg(
      "The thread sidebar and Settings navigation are hidden. Threads stay reachable from links and the command palette.",
    ),
  },
  "t3.thread": {
    description: msg(
      "Runs threads on the environment: agent turns, checkpoints, workflows, thread search and titles, plus the thread page layout.",
    ),
    whenDisabled: msg(
      "Threads cannot be loaded, started or continued, and background thread work such as pull request syncing stops. Saved threads are kept.",
    ),
  },
  "t3.settings": {
    description: msg("The Settings pages, including this one."),
    whenDisabled: msg(
      "Settings pages are hidden, but your saved settings still apply. Use Plugin recovery (Ctrl/Cmd+Alt+P) to turn it back on.",
    ),
  },
  "t3.diff": {
    description: msg(
      "The diff panel and the per-turn diffs that show what each agent turn changed.",
    ),
    whenDisabled: msg(
      "The diff panel and turn diffs are unavailable. Checkpoints are still recorded and source control keeps working.",
    ),
  },
  "t3.preview": {
    description: msg(
      "The built-in browser for previewing local servers, with port discovery, preview tunnels and agent browser automation.",
    ),
    whenDisabled: msg(
      "The browser panel, port discovery and preview tunnels stop, and agents can no longer drive the browser.",
    ),
  },
  "t3.canvas": {
    description: msg("The design canvas, where you and agents draw and edit designs together."),
    whenDisabled: msg(
      "The canvas panel and canvas uploads are unavailable. Existing canvas documents are kept.",
    ),
  },
  "t3.file-preview": {
    description: msg(
      "The panel that opens project files, images and documents for reading and editing.",
    ),
    whenDisabled: msg(
      "Files no longer open in a panel inside T3 Code. Files on disk are not affected.",
    ),
  },
  "t3.pull-requests": {
    description: msg(
      "Pull request pages, review panels and review guides for GitHub, GitLab, Bitbucket and Azure DevOps.",
    ),
    whenDisabled: msg(
      "Pull request pages and panels are hidden, and pull request reads, reviews and syncing stop. Local git keeps working.",
    ),
  },
  "t3.usage": {
    description: msg("The Usage page with token, cost and provider rate-limit summaries."),
    whenDisabled: msg(
      "The Usage page and usage-limit readings are unavailable. Agents keep running normally.",
    ),
  },
  "t3.connections": {
    description: msg(
      "Remote access: T3 Connect, direct endpoints, linked environments and peer pairing, plus the Connections and Access settings.",
    ),
    whenDisabled: msg(
      "This environment stops offering T3 Connect and peer links, so clients connected that way may disconnect. The Connections and Access settings are hidden; local use keeps working.",
    ),
  },
  "t3.providers": {
    description: msg(
      "Installs, signs in to and configures agent providers, and provides the Providers settings.",
    ),
    whenDisabled: msg(
      "Every provider becomes unavailable for new turns and the Providers settings are hidden. Provider settings are kept.",
    ),
  },
  "t3.provider.acpregistry": {
    description: msg(
      "Adds agents installed from the ACP registry as providers that threads can run on.",
    ),
    whenDisabled: msg(
      "Agents from the ACP registry become unavailable and their threads cannot run new turns. Their settings and other providers are kept.",
    ),
  },
  "t3.ui": {
    description: msg(
      "The app layout, command palette, preview mini player and any interface not owned by another plugin.",
    ),
    whenDisabled: msg(
      "The app layout and command palette disappear. Use Plugin recovery (Ctrl/Cmd+Alt+P) to turn it back on.",
    ),
  },
  "t3.persistence": {
    description: msg(
      "Stores threads, projects, events, sessions and pairing links in the environment database.",
    ),
    whenDisabled: msg(
      "Cannot be disabled: the environment needs its database to run and to manage plugins.",
    ),
  },
  "t3.auth": {
    description: msg(
      "Signs clients in, pairs devices and checks what each session is allowed to do.",
    ),
    whenDisabled: msg(
      "Cannot be disabled: without it no client could connect or turn plugins back on.",
    ),
  },
  "t3.http": {
    description: msg(
      "Serves the web app, the environment API, assets, attachment uploads and the WebSocket connection.",
    ),
    whenDisabled: msg("Cannot be disabled: every client reaches the environment through it."),
  },
  "t3.mcp": {
    description: msg(
      "The T3 Code MCP server, which gives agents tools for threads, worktrees, previews and other T3 Code features.",
    ),
    whenDisabled: msg(
      "Agents can no longer call T3 Code tools. Their own built-in tools keep working.",
    ),
  },
  "t3.scheduler": {
    description: msg(
      "Runs scheduled tasks and timed follow-ups, such as resuming a thread after a usage limit resets.",
    ),
    whenDisabled: msg(
      "Scheduled tasks and automatic resumes stop running. Saved schedules are kept and run again once it is back on.",
    ),
  },
  "t3.git": {
    description: msg(
      "Git and other version control: branch status, commits, worktrees, auto-pull and repository discovery.",
    ),
    whenDisabled: msg(
      "Branch status, git actions and worktree setup stop with a source-control-disabled error. Files and threads are not affected.",
    ),
  },
  "t3.terminal": {
    description: msg(
      "Integrated terminals that run shells and project scripts on the environment.",
    ),
    whenDisabled: msg(
      "Terminals cannot be opened. The command tools agents use themselves keep working.",
    ),
  },
  "t3.projects": {
    description: msg(
      "Project folders, workspace files and search, setup scripts, cloning and importing existing agent sessions.",
    ),
    whenDisabled: msg(
      "Projects cannot be added, cloned or searched, and workspace file access stops. Saved projects are kept.",
    ),
  },
  "t3.server": {
    description: msg(
      "Core environment services: settings, keybindings, processes, updates, telemetry and plugin management itself.",
    ),
    whenDisabled: msg("Cannot be disabled: it runs the environment and manages plugins."),
  },
  "t3.client": {
    description: msg(
      "Connects web and desktop clients to environments and keeps their data in sync.",
    ),
    whenDisabled: msg(
      "Cannot be disabled: clients need it to reach environments and to recover plugins.",
    ),
  },
  "t3.desktop": {
    description: msg("The desktop app's integration with the environment it hosts."),
    whenDisabled: msg(
      "Cannot be disabled: the desktop app needs it to host and recover this environment.",
    ),
  },
  "t3.mobile": {
    description: msg("Runs the iOS and Android app's connection, navigation and native features."),
    whenDisabled: msg("Cannot be disabled: the mobile app needs it to run."),
  },
};

/** Translated description and disabled effect of a builtin plugin; undefined for other plugins. */
export function builtinPluginCopy(
  id: string,
  name: string,
  resolve: MFunctionType = mFallback,
): { readonly description: string; readonly whenDisabled: string } | undefined {
  const copy = COPY[id];
  if (copy) {
    return { description: resolve(copy.description), whenDisabled: resolve(copy.whenDisabled) };
  }
  if (!id.startsWith("t3.provider.")) return undefined;
  return {
    description: resolve(
      msg("Adds {name} as an agent provider that threads can run on.", { name }),
    ),
    whenDisabled: resolve(
      msg(
        "{name} becomes unavailable and its threads cannot run new turns. Its settings, its threads and other providers are kept.",
        { name },
      ),
    ),
  };
}
