import { createContext } from "react";

/**
 * True for a thread kept mounted in another slot or under Settings or Usage, or shown as a side chat in its
 * parent's panel; its global shortcuts and listeners stand down. A thread pop-out is in the
 * front of its own window, so it is not one: its listeners go on that window.
 */
export const BackgroundThreadContext = createContext(false);

/** True for a chat kept mounted out of sight, including its side chats. */
export { HiddenPortalContext as HiddenThreadContext } from "../ui/portal-container";
