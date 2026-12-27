// SentinelOne SIGKILLs osascript when an argument (plus the working directory) reaches about
// 1,024 bytes, so scripts go over stdin instead of `-e`.
export const JXA_STDIN_ARGS = ["-l", "JavaScript", "-"] as const;

export function sendJxaScript(stdin: NodeJS.WritableStream | null, script: string): void {
  // A write error means osascript already exited, which the caller sees from the process itself.
  stdin?.on("error", () => undefined);
  stdin?.end(script);
}
