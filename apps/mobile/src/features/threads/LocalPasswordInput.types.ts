import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";

export interface LocalPasswordInputProps {
  readonly children: ReactNode;
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly enabled: boolean;
  readonly onInterrupted: () => void;
  readonly onSend: (password: string, generation: number) => void;
}
