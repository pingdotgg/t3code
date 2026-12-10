import type { BotRunId, ThreadId } from "@t3tools/contracts";

const runningByThread = new Map<ThreadId, BotRunId>();

export function registerBotRunThread(threadId: ThreadId, runId: BotRunId) {
  runningByThread.set(threadId, runId);
  return () => runningByThread.delete(threadId);
}

export function botRunEnvForThread(threadId: ThreadId): Record<string, string> {
  const runId = runningByThread.get(threadId);
  return runId === undefined ? {} : { REFRESH_BOT_RUN_ID: runId };
}
