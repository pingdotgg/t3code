import { createContext } from "react";

export const SplitPaneContext = createContext<{
  paneId: string;
  active: boolean;
  onClose: () => void;
} | null>(null);
