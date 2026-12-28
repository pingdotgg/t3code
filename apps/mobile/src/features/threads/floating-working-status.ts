import { connectionUnavailableLabel } from "@t3tools/client-runtime/thread-connection-status";
import { msg, mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface FloatingStatusAction {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}

export type FloatingWorkingStatus =
  | {
      readonly kind: "child-input";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly onPress: () => void;
    }
  | {
      readonly kind: "stop";
      readonly label: string;
      readonly unresponsive: boolean;
      readonly action: FloatingStatusAction | null;
    }
  | {
      readonly kind: "goal";
      readonly label: string;
      readonly usage: string | null;
      readonly objective: string;
      readonly accessibilityLabel: string;
      readonly onPress: () => void;
      readonly actions: ReadonlyArray<FloatingStatusAction>;
    }
  | { readonly kind: "extension"; readonly label: string; readonly onPress: () => void }
  | { readonly kind: "preparing"; readonly label: string }
  | {
      readonly kind: "connection";
      readonly label: string;
      readonly onPress: () => void;
    };

export function connectionFloatingStatus(
  input: Parameters<typeof connectionUnavailableLabel>[0] & {
    readonly onReconnect: () => void;
    /** Why the host's encryption key blocked the connection, if it did. */
    readonly hostKeyProblem?: "changed" | "unverified" | undefined;
    /** Opens the environment's settings, where a changed key can be trusted. */
    readonly onOpenEnvironment?: () => void;
  },
  resolve: MessageResolver = mSource,
): FloatingWorkingStatus | null {
  const environment = input.environmentLabel ?? resolve(msg("Environment"));
  if (input.hostKeyProblem === "changed") {
    return {
      kind: "connection",
      label: resolve(msg`${{ environment }}'s encryption key changed`),
      onPress: input.onOpenEnvironment ?? input.onReconnect,
    };
  }
  const label =
    input.hostKeyProblem === "unverified"
      ? resolve(msg`Could not verify ${{ environment }}'s encryption key`)
      : connectionUnavailableLabel(input, resolve);
  return label === null ? null : { kind: "connection", label, onPress: input.onReconnect };
}
