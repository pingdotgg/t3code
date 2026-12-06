import type { AppWindowId } from "../lib/appWindows";

export function NativeWindowObserver(_props: {
  readonly windowId: AppWindowId;
  readonly onChange: (state: "active" | "closed") => void;
}) {
  return null;
}
