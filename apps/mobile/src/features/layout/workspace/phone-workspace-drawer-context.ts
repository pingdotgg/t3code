import { createContext, use } from "react";

export const PhoneWorkspaceDrawerContext = createContext<{ readonly open: () => void } | null>(
  null,
);

export function usePhoneWorkspaceDrawer() {
  return use(PhoneWorkspaceDrawerContext);
}
