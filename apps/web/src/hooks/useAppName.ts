import { useAtomValue } from "@effect/atom-react";

import { APP_BASE_NAME } from "../branding";
import { globalUiPolicyAtom } from "../state/server";

/** The product name for copy: the policy's `ui.appName`, as in the window title, else T3 Code. */
export function useAppName(): string {
  return useAtomValue(globalUiPolicyAtom)?.appName ?? APP_BASE_NAME;
}
