import { CopyButton } from "./CopyButton";
import { Field, Input } from "./ui/field";

const INVITATION_HINT = import.meta.env.VITE_CABRICODE_WEB_URL
  ? "Send it to them. It opens in the CabriCode web app and is not shown again."
  : "Send it to them; it is not shown again. It carries this dashboard's address, so put the web app's there first if that is another one.";

export function CopyLink({
  label,
  url,
  hint = INVITATION_HINT,
}: {
  readonly label: string;
  readonly url: string;
  readonly hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-end gap-2">
        <Field label={label} className="flex-1">
          <Input
            readOnly
            value={url}
            className="font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
        <CopyButton text={url} successMessage="Link copied to clipboard" />
      </div>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
