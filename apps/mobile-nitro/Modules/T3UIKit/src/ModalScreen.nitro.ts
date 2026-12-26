import { Android, iOS } from "nitro-core";
import type { View, ViewController } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ModalScreen";

/**
 * Presents its children in `viewController` over the window's top view controller while mounted,
 * like react-native-screens' formSheet, pageSheet and fullScreenModal routes. The first navigation
 * controller inside gets a close button on its root screen. Size its layout to `viewController`.
 */
@iOS({ language: "swift", implementation: { className: "HybridModalScreen" } })
@Android({ language: "kotlin", implementation: { className: "HybridModalScreen" } })
export declare class ModalScreen extends View {
  public constructor();
  /** The presented controller whose view holds the children. */
  readonly viewController: ViewController;
  /** `formSheet`, `pageSheet` or `fullScreenModal`; read when it presents. Sheets show a grabber. */
  presentation: string;
  /** Sheet heights as fractions of the largest; 1 is the large detent. Empty is large only. */
  detents: number[];
  /** The user closed it: swiped it down or pressed the close button. It stays up until unmounted. */
  setOnDismiss(listener: (() => void) | undefined): void;
  /** While set, a user's dismissal, except the close button's, calls this and it stays up. */
  setOnDismissPrevented(listener: (() => void) | undefined): void;
  /** Dismisses it showing a snapshot of its content, which React is about to unmount. */
  dismiss(): void;
}
