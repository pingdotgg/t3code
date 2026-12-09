// @effect-diagnostics globalTimers:off - The extension runs without an Effect runtime.
// @effect-diagnostics globalDate:off - The extension runs without an Effect runtime.
import type { ChromeDownload } from "@t3tools/contracts";

import { ANY_CHAT } from "./groups.ts";
import { downloadStartedBy, lastCommandAt } from "./page.ts";
import { tabOwner } from "./tabs.ts";
import { sessionRestored } from "./update.ts";

const AGENT_DOWNLOADS_KEY = "agentDownloads";
const MAX_REMEMBERED = 50;
const MAX_REPORTED = 10;
// The debugger's download event can trail chrome.downloads' by a moment.
const START_WAIT_MS = 1_500;
const START_POLL_MS = 100;
// A download an agent's action started begins within this long of its last command to the tab.
const RECENT_COMMAND_MS = 15_000;

/** A download an agent tab started, and the chat that owned the tab then. */
interface AgentDownload {
  readonly id: number;
  readonly owner: string;
}

const remembered = async (): Promise<AgentDownload[]> => {
  await sessionRestored;
  const stored = (await chrome.storage.session.get(AGENT_DOWNLOADS_KEY))[AGENT_DOWNLOADS_KEY];
  return Array.isArray(stored) ? (stored as AgentDownload[]) : [];
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The tab that started a download: the debugger saw it begin, else an agent tab on its page. */
const startingTab = async (item: chrome.downloads.DownloadItem) => {
  const urls = [item.url, item.finalUrl].filter((url): url is string => Boolean(url));
  for (let waited = 0; waited <= START_WAIT_MS; waited += START_POLL_MS) {
    for (const url of urls) {
      const tabId = downloadStartedBy(url);
      if (tabId !== undefined) return chrome.tabs.get(tabId).catch(() => undefined);
    }
    await pause(START_POLL_MS);
  }
  if (!item.referrer) return undefined;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const now = Date.now();
  return tabs.find(
    (tab) =>
      tab.id !== undefined &&
      tab.url === item.referrer &&
      now - (lastCommandAt(tab.id) ?? 0) < RECENT_COMMAND_MS,
  );
};

/**
 * Downloads carry no tab, so one is an agent's only when an agent tab it was driving started
 * it. The user's own downloads stay private, even from a site an agent tab also has open.
 */
export const trackAgentDownloads = () =>
  chrome.downloads.onCreated.addListener((item) => {
    void (async () => {
      const tab = await startingTab(item);
      const owner = tab === undefined ? undefined : await tabOwner(tab);
      if (owner === undefined) return;
      const next = [...(await remembered()), { id: item.id, owner }].slice(-MAX_REMEMBERED);
      await chrome.storage.session.set({ [AGENT_DOWNLOADS_KEY]: next });
    })().catch(() => undefined);
  });

/** Downloads a chat's tabs started, and those from tabs shared with every chat. */
export const agentDownloads = async (chatId: string): Promise<ChromeDownload[]> => {
  const ids = new Set(
    (await remembered())
      .filter((download) => download.owner === chatId || download.owner === ANY_CHAT)
      .map((download) => download.id),
  );
  if (ids.size === 0) return [];
  const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 200 });
  return items
    .filter((item) => ids.has(item.id))
    .slice(0, MAX_REPORTED)
    .map((item) => ({
      id: item.id,
      url: item.finalUrl || item.url,
      filename: item.filename,
      state: item.state,
      bytes: item.bytesReceived,
      ...(item.error === undefined ? {} : { error: item.error }),
    }));
};
