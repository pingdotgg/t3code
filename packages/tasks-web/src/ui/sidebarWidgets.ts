export const SIDEBAR_WIDGETS_STORAGE_KEY = "cue:right-sidebar-widgets:v2";
const SIDEBAR_WIDGETS_CHANGE_EVENT = "cue:right-sidebar-widgets-change";

export const SIDEBAR_WIDGET_IDS = [
  "needsYou",
  "working",
  "readyToDeploy",
  "deploying",
  "schedules",
] as const;
export type SidebarWidgetId = (typeof SIDEBAR_WIDGET_IDS)[number];

export interface SidebarWidgetPreferences {
  readonly needsYou: boolean;
  readonly working: boolean;
  readonly readyToDeploy: boolean;
  readonly deploying: boolean;
  readonly schedules: boolean;
}

export const DEFAULT_SIDEBAR_WIDGETS: SidebarWidgetPreferences = {
  needsYou: true,
  working: true,
  readyToDeploy: true,
  deploying: true,
  schedules: false,
};

let cachedRaw: string | null | undefined = undefined;
let cachedSnapshot: SidebarWidgetPreferences = DEFAULT_SIDEBAR_WIDGETS;

export function parseSidebarWidgets(raw: string | null): SidebarWidgetPreferences {
  if (!raw) return DEFAULT_SIDEBAR_WIDGETS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_SIDEBAR_WIDGETS;
    const record = parsed as Record<string, unknown>;
    const deploy = typeof record.deployQueue === "boolean" ? record.deployQueue : undefined;
    return {
      needsYou:
        typeof record.needsYou === "boolean" ? record.needsYou : DEFAULT_SIDEBAR_WIDGETS.needsYou,
      working:
        typeof record.working === "boolean" ? record.working : DEFAULT_SIDEBAR_WIDGETS.working,
      readyToDeploy:
        typeof record.readyToDeploy === "boolean"
          ? record.readyToDeploy
          : (deploy ?? DEFAULT_SIDEBAR_WIDGETS.readyToDeploy),
      deploying:
        typeof record.deploying === "boolean"
          ? record.deploying
          : (deploy ?? DEFAULT_SIDEBAR_WIDGETS.deploying),
      schedules:
        typeof record.schedules === "boolean"
          ? record.schedules
          : DEFAULT_SIDEBAR_WIDGETS.schedules,
    };
  } catch {
    return DEFAULT_SIDEBAR_WIDGETS;
  }
}

export function isDefaultSidebarWidgets(prefs: SidebarWidgetPreferences): boolean {
  return (
    prefs.needsYou === DEFAULT_SIDEBAR_WIDGETS.needsYou &&
    prefs.working === DEFAULT_SIDEBAR_WIDGETS.working &&
    prefs.readyToDeploy === DEFAULT_SIDEBAR_WIDGETS.readyToDeploy &&
    prefs.deploying === DEFAULT_SIDEBAR_WIDGETS.deploying &&
    prefs.schedules === DEFAULT_SIDEBAR_WIDGETS.schedules
  );
}

export function readSidebarWidgets(): SidebarWidgetPreferences {
  if (typeof window === "undefined") return DEFAULT_SIDEBAR_WIDGETS;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDGETS_STORAGE_KEY);
    if (raw === cachedRaw) return cachedSnapshot;
    cachedRaw = raw;
    cachedSnapshot = parseSidebarWidgets(raw);
    return cachedSnapshot;
  } catch {
    return DEFAULT_SIDEBAR_WIDGETS;
  }
}

export function writeSidebarWidgets(next: SidebarWidgetPreferences): void {
  if (typeof window === "undefined") return;
  try {
    if (isDefaultSidebarWidgets(next)) {
      window.localStorage.removeItem(SIDEBAR_WIDGETS_STORAGE_KEY);
      cachedRaw = null;
      cachedSnapshot = DEFAULT_SIDEBAR_WIDGETS;
    } else {
      const serialized = JSON.stringify(next);
      window.localStorage.setItem(SIDEBAR_WIDGETS_STORAGE_KEY, serialized);
      cachedRaw = serialized;
      cachedSnapshot = next;
    }
    window.dispatchEvent(new Event(SIDEBAR_WIDGETS_CHANGE_EVENT));
  } catch {
    // Ignore storage failures in private browsing or restricted embeds.
  }
}

export function toggleSidebarWidget(id: SidebarWidgetId): SidebarWidgetPreferences {
  const current = readSidebarWidgets();
  const next: SidebarWidgetPreferences = {
    ...current,
    [id]: !current[id],
  };
  writeSidebarWidgets(next);
  return next;
}

export function resetSidebarWidgets(): SidebarWidgetPreferences {
  writeSidebarWidgets(DEFAULT_SIDEBAR_WIDGETS);
  return DEFAULT_SIDEBAR_WIDGETS;
}

export function subscribeSidebarWidgets(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onChange = () => listener();
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SIDEBAR_WIDGETS_STORAGE_KEY) {
      cachedRaw = undefined;
      listener();
    }
  };
  window.addEventListener(SIDEBAR_WIDGETS_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SIDEBAR_WIDGETS_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}
