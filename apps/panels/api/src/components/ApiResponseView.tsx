import { Check, CircleAlert, Copy, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";

import { ApiTabs } from "@/components/ApiTabs";
import { Button } from "@/components/ui/button";
import { cn, formatBytes, formatMs } from "@/lib/utils";
import type { ApiResponsePayload } from "@/types";

type ResponseTab = "body" | "headers";

function StatusBadge({ status, statusText }: { status: number; statusText: string }) {
  const tone =
    status >= 200 && status < 300
      ? "bg-success/15 text-success-foreground"
      : status >= 300 && status < 400
        ? "bg-info/15 text-info-foreground"
        : status >= 400 && status < 500
          ? "bg-warning/15 text-warning-foreground"
          : "bg-destructive/15 text-destructive-foreground";

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums",
        tone,
      )}
    >
      <span>{status}</span>
      {statusText ? <span className="font-sans font-normal opacity-90">{statusText}</span> : null}
    </span>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg bg-warning/12 px-3 py-2 text-ui text-warning-foreground">
      <CircleAlert className="size-4 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

function formatResponseBody(
  response: ApiResponsePayload,
  pretty: boolean,
): { text: string; isJson: boolean } {
  if (response.bodyEncoding === "base64") {
    return {
      text: `Binary response (${formatBytes(response.size)}). The panel displays text bodies only.`,
      isJson: false,
    };
  }
  const raw = response.body;
  const contentType = response.headers.find(
    (header) => header.name.toLowerCase() === "content-type",
  );
  const looksJson = contentType?.value.includes("json") || /^\s*[[{]/.test(raw);
  if (!looksJson) {
    return { text: raw, isJson: false };
  }
  try {
    const parsed = JSON.parse(raw);
    return { text: pretty ? JSON.stringify(parsed, null, 2) : raw, isJson: true };
  } catch {
    return { text: raw, isJson: false };
  }
}

export function ApiResponseView({
  response,
  sending,
}: {
  response: ApiResponsePayload | null;
  sending: boolean;
}) {
  const [tab, setTab] = useState<ResponseTab>("body");
  const [pretty, setPretty] = useState(true);
  const [copied, setCopied] = useState(false);

  const formatted = useMemo(
    () => (response ? formatResponseBody(response, pretty) : { text: "", isJson: false }),
    [response, pretty],
  );

  const copyBody = async () => {
    if (!formatted.text) return;
    try {
      await navigator.clipboard.writeText(formatted.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  if (!response) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-muted-foreground text-ui">
        {sending ? (
          <div className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" />
            <span>Sending request…</span>
          </div>
        ) : (
          <span>Send the request to inspect the response.</span>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ApiTabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "body", label: "Response" },
          { id: "headers", label: "Headers", count: response.headers.length },
        ]}
        trailing={
          sending ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          ) : response.error ? null : (
            <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
              <StatusBadge status={response.status} statusText={response.statusText} />
              <span>{formatMs(response.durationMs)}</span>
              <span>{formatBytes(response.size)}</span>
              {tab === "body" && formatted.isJson ? (
                <button
                  type="button"
                  onClick={() => setPretty((v) => !v)}
                  className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                >
                  {pretty ? "Pretty" : "Raw"}
                </button>
              ) : null}
              {tab === "body" && formatted.text ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Copy response body"
                  onClick={() => void copyBody()}
                >
                  {copied ? <Check className="text-success-foreground" /> : <Copy />}
                </Button>
              ) : null}
            </div>
          )
        }
      />

      {response.error ? <Notice>{response.error}</Notice> : null}
      {response.truncated ? (
        <Notice>The body is larger than 20 MB; showing the first 20 MB.</Notice>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto bg-code-background/40">
        {tab === "body" ? (
          formatted.text ? (
            <pre className="m-0 whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-xs leading-5 text-foreground">
              {formatted.text}
            </pre>
          ) : response.error ? null : (
            <p className="px-3 py-3 text-muted-foreground text-ui">Empty response body.</p>
          )
        ) : response.headers.length === 0 ? (
          <p className="px-3 py-3 text-muted-foreground text-ui">No response headers.</p>
        ) : (
          <div className="flex flex-col pb-2">
            {response.headers.map((header, index) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- repeated header names such as Set-Cookie need the index
                key={`${header.name}-${index}`}
                className="flex gap-3 border-b border-shell-divider px-3 py-2 font-mono text-xs"
              >
                <span className="w-2/5 shrink-0 break-all text-muted-foreground">
                  {header.name}
                </span>
                <span className="min-w-0 break-all text-foreground">{header.value}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
