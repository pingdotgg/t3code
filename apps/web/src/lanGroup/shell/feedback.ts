import { stackedThreadToast, toastManager } from "../../components/ui/toast";

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A failed group action, told the way the board tells its failures. */
export function toastLanGroupFailure(title: string, error: unknown): void {
  toastManager.add(stackedThreadToast({ type: "error", title, description: errorText(error) }));
}
