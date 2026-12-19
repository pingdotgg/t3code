import { createContext, type ReactNode } from "react";

/** Controls the surface around a chat adds to its composer's footer, before the microphone. */
export const ComposerFooterActionsContext = createContext<ReactNode>(null);
