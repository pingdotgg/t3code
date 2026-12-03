import type { EnvironmentId, JarvisToday, ThreadId } from "@t3tools/contracts";

type JarvisTodayView =
  | { kind: "no-environment" }
  | { kind: "loading" }
  | { kind: "open"; threadId: ThreadId }
  | { kind: "can-start"; detail: string | null }
  | {
      kind: "unavailable";
      availability: "disabled" | "not-installed" | "needs-update";
      detail: string | null;
    }
  | { kind: "failed" };

export function jarvisTodayView(input: {
  environmentId: EnvironmentId | null;
  data: JarvisToday | null;
  error: unknown | null;
}): JarvisTodayView {
  const { environmentId, data, error } = input;
  if (environmentId === null) return { kind: "no-environment" };
  if (data === null) return error === null ? { kind: "loading" } : { kind: "failed" };
  if (data.today !== null) return { kind: "open", threadId: data.today };

  const { availability, detail } = data.status;
  if (availability === "ready") return { kind: "can-start", detail: null };
  if (availability === "watcher-down") return { kind: "can-start", detail };
  return { kind: "unavailable", availability, detail };
}
