import { useAuth } from "@clerk/react";
import { useNavigate } from "@tanstack/react-router";

export type AccountSettingsSection =
  | "account-t3-connect"
  | "account-t3-chat"
  | "account-mobile-clients";

export function useOpenAccountSettings(): ((section?: AccountSettingsSection) => void) | null {
  const { isSignedIn } = useAuth();
  const navigate = useNavigate();

  if (!isSignedIn) return null;

  return (section: AccountSettingsSection = "account-t3-connect") => {
    void navigate({
      to: "/settings/account",
      hash: section,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };
}
