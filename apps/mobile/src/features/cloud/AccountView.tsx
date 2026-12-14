import { useEffect, useState } from "react";
import { View } from "react-native";

import { useCloudAuth } from "./CloudAuthProvider";
import { OpenConnectAuthView } from "./OpenConnectAuthView";
import { OpenConnectProfileView } from "./OpenConnectProfileView";

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useCloudAuth();
  // Fixed once OpenConnect loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when OpenConnect's auth store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : shownSignedIn ? (
        <OpenConnectProfileView onHostBack={onClose} />
      ) : (
        <OpenConnectAuthView onHostBack={onClose} />
      )}
    </View>
  );
}
