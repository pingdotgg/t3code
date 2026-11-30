import { createContext } from "react";

/**
 * True for a thread kept mounted under Settings or Usage, or shown as a side chat in its
 * parent's panel; its global shortcuts and listeners stand down.
 */
export const BackgroundThreadContext = createContext(false);

/** True only for a thread kept mounted out of sight under Settings or Usage. */
export const HiddenThreadContext = createContext(false);

/**
 * A pane of a split view, null outside one. The route follows the focused pane; an unfocused
 * pane's thread also gets `BackgroundThreadContext` and hides its right panel.
 */
export const SplitPaneContext = createContext<{
  readonly focused: boolean;
  readonly close: () => void;
} | null>(null);
