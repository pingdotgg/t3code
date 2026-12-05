import { getClerkInstance } from "@clerk/expo";
import { Platform } from "react-native";

export type NativeClerkAuthReconcileResult = "signed-in" | "signed-out" | "sync-failed";

export interface ReconcilableClerk {
  readonly __internal_reconcileNativeAuth?: () => Promise<NativeClerkAuthReconcileResult>;
}

function readDefaultClerk(): ReconcilableClerk | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  try {
    return getClerkInstance() as unknown as ReconcilableClerk;
  } catch {
    return null;
  }
}

/**
 * Reconciles JS Clerk against the native Clerk SDK through the active
 * nativeClientSync engine before mounting AuthView.
 */
export async function reconcileNativeClerkAuth(deps?: {
  readonly clerk?: ReconcilableClerk | null;
}): Promise<NativeClerkAuthReconcileResult> {
  const clerk = deps && "clerk" in deps ? deps.clerk : readDefaultClerk();
  const reconcile = clerk?.__internal_reconcileNativeAuth;
  if (typeof reconcile !== "function") return "signed-out";
  try {
    return await reconcile();
  } catch {
    return "sync-failed";
  }
}
