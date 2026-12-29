import { CopyButton } from "../CopyButton";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Field, Input } from "../ui/field";

export interface NewSecret {
  readonly label: string;
  readonly secret: string;
}

/** The one time a secret is on screen: the server cannot show it again. */
export function SecretNotice({
  shown: { label, secret },
  hint,
  onDismiss,
}: {
  readonly shown: NewSecret;
  readonly hint: string;
  readonly onDismiss: () => void;
}) {
  return (
    <Alert role="alert" tone="warning" className="flex flex-col gap-3">
      <p className="font-medium">Copy it now: it is not shown again.</p>
      <div className="flex flex-wrap items-end gap-2">
        <Field label={label} className="min-w-60 flex-1">
          <Input
            readOnly
            value={secret}
            className="font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
        <CopyButton text={secret} successMessage="Copied to clipboard" />
        <Button onClick={onDismiss}>Done</Button>
      </div>
      <p className="text-xs">{hint}</p>
    </Alert>
  );
}
