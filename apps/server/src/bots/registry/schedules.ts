import * as Cron from "effect/Cron";
import * as Result from "effect/Result";

export function parseBotCron(expression: string) {
  return Cron.parse(expression);
}

export function nextBotDueAt(cron: string, from: number): string | null {
  const parsed = parseBotCron(cron);
  if (Result.isFailure(parsed)) return null;
  try {
    return Cron.next(parsed.success, from).toISOString();
  } catch {
    return null;
  }
}
