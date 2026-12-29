import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "./ui/button";
import { toast } from "./ui/toast";

export function CopyButton({
  text,
  accessibleLabel,
  successMessage,
}: {
  readonly text: string;
  readonly accessibleLabel?: string;
  readonly successMessage: string;
}) {
  const [copied, setCopied] = useState(false);
  const reset = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  const copy = async () => {
    window.clearTimeout(reset.current);
    try {
      // Absent on a plain HTTP origin, which lands in the catch as well.
      await navigator.clipboard.writeText(text);
      setCopied(true);
      reset.current = window.setTimeout(() => setCopied(false), 2000);
      toast.success(successMessage);
    } catch {
      toast.error("The browser refused to copy. Select the text and copy it yourself.");
    }
  };
  return (
    <Button aria-label={accessibleLabel} onClick={() => void copy()}>
      {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}
