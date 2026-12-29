import { createContext, use } from "react";

import type { OpenUiActionStep } from "./openUiActions";
import type { OpenUiClickModifiers } from "./openUiLinks";

/** What the block lets the cards it draws do. Nothing else reaches the host. */
interface OpenUiRuntime {
  /** False where there is no composer to draft into, such as a shared or read-only view. */
  readonly canDraft: boolean;
  /** False where no link host is wired up, so a link button would do nothing. */
  readonly canOpenLinks: boolean;
  readonly perform: (step: OpenUiActionStep, event: OpenUiClickModifiers) => void;
}

const OpenUiRuntimeContext = createContext<OpenUiRuntime>({
  canDraft: false,
  canOpenLinks: false,
  perform: () => {},
});

export const OpenUiRuntimeProvider = OpenUiRuntimeContext.Provider;

export const useOpenUiRuntime = (): OpenUiRuntime => use(OpenUiRuntimeContext);
