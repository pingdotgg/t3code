import {
  isJarvisThread,
  type EnvironmentId,
  type JarvisToday,
  type PluginCard,
  type ThreadId,
} from "@t3tools/contracts";

type JarvisEntryView =
  | { readonly kind: "hidden" | "failed" }
  | { readonly kind: "open"; readonly threadId: ThreadId; readonly day: string }
  | { readonly kind: "can-start" | "unavailable"; readonly detail: string | null };

export function jarvisEntryView(data: JarvisToday | null, error: string | null): JarvisEntryView {
  if (data === null) return { kind: error === null ? "hidden" : "failed" };
  const { availability, detail } = data.status;
  if (availability === "disabled") return { kind: "hidden" };
  if (data.today !== null) return { kind: "open", threadId: data.today, day: data.day };
  return availability === "ready" || availability === "watcher-down"
    ? { kind: "can-start", detail }
    : { kind: "unavailable", detail };
}

export function jarvisWaitingCount(cards: ReadonlyArray<Pick<PluginCard, "kind" | "actions">>) {
  return cards.filter((card) => card.kind === "jarvis.proposal" && card.actions.length > 0).length;
}

export function formatJarvisDay(day: string, locale: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return day;
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function jarvisRuntimeIsReadOnly(
  shell: Parameters<typeof isJarvisThread>[0],
  detail: Parameters<typeof isJarvisThread>[0] | undefined,
): boolean {
  return isJarvisThread(detail ?? shell);
}

export function primaryJarvisEnvironmentId(
  entries: ReadonlyMap<
    EnvironmentId,
    { readonly enabled: boolean; readonly target: { readonly _tag: string } }
  >,
): EnvironmentId | null {
  let firstEnabled: EnvironmentId | null = null;
  for (const [id, entry] of entries) {
    if (!entry.enabled) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") return id;
    firstEnabled ??= id;
  }
  return firstEnabled;
}
