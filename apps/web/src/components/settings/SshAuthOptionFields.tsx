import { type KeyboardEvent, useState } from "react";
import { T } from "gt-react";

import { Input } from "../ui/input";

export function SshAuthOptionFields({
  identityFile,
  certificateFile,
  disabled,
  onIdentityFileChange,
  onCertificateFileChange,
  onKeyDown,
}: {
  readonly identityFile: string;
  readonly certificateFile: string;
  readonly disabled: boolean;
  readonly onIdentityFileChange: (value: string) => void;
  readonly onCertificateFileChange: (value: string) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const [isOpen, setIsOpen] = useState(
    () => identityFile.trim().length > 0 || certificateFile.trim().length > 0,
  );

  return (
    <details
      open={isOpen}
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
      className="text-xs"
    >
      <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
        <T>SSH options</T>
      </summary>
      <div className="mt-3 space-y-3">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Private key (IdentityFile)</T>
          </span>
          <Input
            dir="ltr"
            value={identityFile}
            onChange={(event) => onIdentityFileChange(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="~/.ssh/id_ed25519"
            disabled={disabled}
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Certificate (CertificateFile)</T>
          </span>
          <Input
            dir="ltr"
            value={certificateFile}
            onChange={(event) => onCertificateFileChange(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="~/.ssh/id_ed25519-cert.pub"
            disabled={disabled}
            spellCheck={false}
          />
        </label>
        <p className="text-2xs text-muted-foreground">
          <T>Optional. Leave blank to use your SSH config or agent.</T>
        </p>
      </div>
    </details>
  );
}
