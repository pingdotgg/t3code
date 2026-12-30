import { useGT } from "gt-react";

import { AuthField } from "./CloudAuthForm";

/** The code of an authenticator app, or where it may stand in for one, a backup code. */
export function MfaCodeField({
  allowsBackupCode = false,
  autoFocus = false,
  value,
  onChange,
}: {
  readonly allowsBackupCode?: boolean;
  readonly autoFocus?: boolean;
  readonly value: string;
  readonly onChange: (code: string) => void;
}) {
  const gt = useGT();
  return (
    <AuthField
      label={allowsBackupCode ? gt`Authentication code or backup code` : gt`Authentication code`}
      autoComplete="one-time-code"
      autoFocus={autoFocus}
      spellCheck={false}
      minLength={6}
      maxLength={16}
      {...(allowsBackupCode ? { autoCapitalize: "characters" } : { inputMode: "numeric" })}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}
