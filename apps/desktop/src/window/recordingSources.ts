import type { DesktopRecordingSource } from "@t3tools/contracts";

const APP_ICON_SIZE = 32;

interface SourceImage {
  isEmpty(): boolean;
  resize(size: { width: number; height: number }): { toDataURL(): string };
}

/** The fields of an Electron `DesktopCapturerSource` the picker uses. */
export interface CapturedSource {
  readonly id: string;
  readonly name: string;
  readonly display_id: string;
  readonly appIcon: SourceImage | null;
}

/** Screens first, the primary one leading; then windows in the order the OS reports, this app's own last. */
export function toRecordingSources(input: {
  readonly sources: ReadonlyArray<CapturedSource>;
  readonly previews: ReadonlyMap<string, string>;
  readonly primaryDisplayId: string;
  readonly displayLabels: ReadonlyMap<string, string>;
  readonly ownWindowIds: ReadonlySet<string>;
}): DesktopRecordingSource[] {
  const screens: DesktopRecordingSource[] = [];
  const windows: DesktopRecordingSource[] = [];
  const ownWindows: DesktopRecordingSource[] = [];
  for (const source of input.sources) {
    const screen = source.id.startsWith("screen:");
    const icon = source.appIcon && !source.appIcon.isEmpty() ? source.appIcon : null;
    const entry: DesktopRecordingSource = {
      id: source.id,
      kind: screen ? "screen" : "window",
      name: (screen ? input.displayLabels.get(source.display_id) : undefined) || source.name,
      primary: screen && source.display_id === input.primaryDisplayId,
      appIconDataUrl: icon
        ? icon.resize({ width: APP_ICON_SIZE, height: APP_ICON_SIZE }).toDataURL()
        : null,
      thumbnailDataUrl: input.previews.get(source.id) ?? null,
    };
    if (screen) {
      if (entry.primary) screens.unshift(entry);
      else screens.push(entry);
    } else if (input.ownWindowIds.has(source.id)) ownWindows.push(entry);
    else windows.push(entry);
  }
  return [...screens, ...windows, ...ownWindows];
}
