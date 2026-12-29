import { createStoredImageRefusals } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export const storedAttachmentImageRefusals = createStoredImageRefusals();

export function clearStoredAttachmentImageRefusalsForEnvironment(
  environmentId: EnvironmentId,
): void {
  storedAttachmentImageRefusals.clearEnvironment(environmentId);
}
