import { failedChecksClipboardText } from "@t3tools/client-runtime/pull-request-checks";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function CopyFailedChecksButton({
  detail,
  stale = false,
}: {
  detail: Pick<PullRequestDetail, "url" | "checks">;
  stale?: boolean;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt`Failed to copy` }),
  });
  const text = stale ? null : failedChecksClipboardText(detail);
  if (text === null) return null;
  const Icon = isCopied ? CheckIcon : CopyIcon;
  return (
    <Button size="xs-multiline" variant="ghost-muted" onClick={() => copyToClipboard(text)}>
      <Icon aria-hidden className="size-3" />
      <span className="grid">
        <span className="col-start-1 row-start-1 aria-hidden:invisible" aria-hidden={isCopied}>
          {gt`Copy failed checks`}
        </span>
        {isCopied ? <span className="col-start-1 row-start-1">{gt`Copied`}</span> : null}
      </span>
    </Button>
  );
}
