import { runClaudeHistoryWorker } from "./claudeHistoryWorker.ts";

const [method, sessionId, rawOptions] = process.argv.slice(2);
runClaudeHistoryWorker(method, sessionId, rawOptions).catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
