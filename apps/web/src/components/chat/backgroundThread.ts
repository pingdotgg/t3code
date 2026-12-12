import { createContext } from "react";

/**
 * True for a thread kept mounted under Settings or Usage, or shown as a side chat in its
 * parent's panel; its global shortcuts and listeners stand down. A thread pop-out is in the
 * front of its own window, so it is not one: its listeners go on that window.
 */
export const BackgroundThreadContext = createContext(false);

/**
 * True for a thread kept mounted out of sight: under Settings or Usage, or as a pane tab
 * that is off screen or scrolled out of the window.
 */
export const HiddenThreadContext = createContext(false);
