import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "./ui/button";
import { Field, Input } from "./ui/field";
import { toast } from "./ui/toast";

export function CopyLink({ label, url }: { readonly label: string; readonly url: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const reset = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  const copy = async () => {
    window.clearTimeout(reset.current);
    try {
      // Absent on a plain HTTP origin, which lands in the catch as well.
      await navigator.clipboard.writeText(url);
      setState("copied");
      reset.current = window.setTimeout(() => setState("idle"), 2000);
      toast.success("Link copied to clipboard");
    } catch {
      setState("failed");
    }
  };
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
        <Button onClick={() => void copy()}>
          {state === "copied" ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {state === "failed"
          ? "The browser refused to copy. Select the link and copy it yourself."
          : import.meta.env.VITE_CABRICODE_WEB_URL
            ? "Send it to them. It opens in the CabriCode web app and is not shown again."
            : "Send it to them; it is not shown again. It carries this dashboard's address, so put the web app's there first if that is another one."}
      </p>
    </div>
  );
}
