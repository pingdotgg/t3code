import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createContext, use, type ComponentType, type ReactNode } from "react";

import type { OpenUiLinkHost } from "./openUiLinks";

export interface OpenUiFenceProps {
  readonly code: string;
  readonly streaming: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly links: OpenUiLinkHost;
  readonly children: ReactNode;
}

// The thread view provides the component, so the import() of the renderers lives in code only the
// main app reaches. Imported by ChatMarkdown directly, it would sit in a module the epub preview
// entry also bundles and split the startup chunks.
const OpenUiFenceContext = createContext<ComponentType<OpenUiFenceProps> | null>(null);

export const OpenUiFenceProvider = OpenUiFenceContext.Provider;

export const useOpenUiFence = (): ComponentType<OpenUiFenceProps> | null => use(OpenUiFenceContext);
