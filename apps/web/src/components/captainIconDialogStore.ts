import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { create } from "zustand";

/** The captain whose icon the user edits. `CaptainIconDialogHost` shows the dialog. */
export const useCaptainIconDialog = create<{ readonly captain: EnvironmentThreadShell | null }>(
  () => ({ captain: null }),
);
