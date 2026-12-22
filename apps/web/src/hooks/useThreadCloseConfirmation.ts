import * as Schema from "effect/Schema";

import { useLocalStorage } from "./useLocalStorage";

// A custom frontend can run in a desktop shell that predates this preference.
export function useThreadCloseConfirmation() {
  return useLocalStorage("t3code:confirm-thread-close:v1", true, Schema.Boolean);
}
