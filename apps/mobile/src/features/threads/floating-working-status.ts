import { connectionUnavailableLabel } from "@t3tools/client-runtime/state/thread-notices";
import { mSource } from "gt-react-native";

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

/** The pill for an environment that stays out of reach until it is reconnected. */
export function connectionFloatingStatus(
  input: Parameters<typeof connectionUnavailableLabel>[0] & { readonly onReconnect: () => void },
  resolve: MessageResolver = mSource,
): FloatingWorkingStatus | null {
  const label = connectionUnavailableLabel(input, resolve);
  return label === null ? null : { kind: "connection", label, onPress: input.onReconnect };
}
