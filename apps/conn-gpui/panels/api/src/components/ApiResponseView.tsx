import { useMemo, useState } from "react";

import {
  EmptyState,
  IconButton,
  SectionTabs,
  TextButton,
  WarningNotice,
} from "@/components/chrome";
import { Icon } from "@/components/Icon";
import { Tooltip } from "@/components/ui/tooltip";
import {
  type BadgeVariant,
  IDLE_TEXT,
  SENDING_TEXT,
  responseBodyContent,
  responseNotices,
  responseSummary,
} from "@/lib/responseView";
import { cn } from "@/lib/utils";
import type { ApiResponsePayload } from "@/types";

// `render_response` of the native panel.
type ResponseTab = "body" | "headers";

const BADGE_TONE: Record<BadgeVariant, string> = {
  success: "bg-success/14 text-success",
  warning: "bg-warning/14 text-warning",
  error: "bg-destructive/14 text-destructive",
  info: "bg-info/14 text-info",
};

/** `status_badge`: the status code in a small pill colored by class. */
function StatusBadge({ status, variant }: { status: number; variant: BadgeVariant }) {
  return (
    <span
      className={cn(
        "h-[18px] shrink-0 rounded-full px-1.5 font-mono text-[11px] leading-[18px] font-semibold",
        BADGE_TONE[variant],
      )}
    >
      {status}
    </span>
  );
}

function CopyBodyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const label = copied ? "Copied" : "Copy response";
  return (
    <Tooltip
      label={label}
      render={
        <IconButton
          icon={copied ? "check" : "copy"}
          label={label}
          onClick={() => {
            void navigator.clipboard.writeText(text).then(
              () => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              },
              () => {},
            );
          }}
        />
      }
    />
  );
}

export function ApiResponseView({
  response,
  sending,
}: {
  response: ApiResponsePayload | null;
  sending: boolean;
}) {
  const [tab, setTab] = useState<ResponseTab>("body");

  const [raw, setRaw] = useState(false);
  const body = useMemo(() => (response ? responseBodyContent(response) : null), [response]);

  if (!response || !body) {
    return <EmptyState>{sending ? SENDING_TEXT : IDLE_TEXT}</EmptyState>;
  }

  const summary = responseSummary(response);
  const hasRawView = response.bodyEncoding === "text" && !body.empty && body.text !== response.body;
  const displayedBody = raw && hasRawView ? response.body : body.text;
  const trailing = sending ? (
    <Icon name="spinner" size={16} className="text-muted-foreground" />
  ) : summary ? (
    <div className="flex items-center gap-2 text-ui text-muted-foreground tabular-nums">
      <StatusBadge status={summary.status} variant={summary.variant} />
      <span className="whitespace-nowrap">{summary.duration}</span>
      <span className="whitespace-nowrap">{summary.size}</span>
    </div>
  ) : null;

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <SectionTabs
        label="Response"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "body", label: "Response" },
          { id: "headers", label: "Headers", count: response.headers.length },
        ]}
        trailing={trailing}
      />
      {responseNotices(response).map((notice) => (
        <WarningNotice key={notice}>{notice}</WarningNotice>
      ))}
      <div className="group relative min-h-0 flex-1 overflow-y-auto">
        {tab === "body" && !body.empty && body.text ? (
          <div className="absolute end-2 top-1 flex items-center rounded-md bg-background opacity-0 focus-within:opacity-100 group-hover:opacity-100">
            {hasRawView ? (
              <TextButton onClick={() => setRaw(!raw)}>
                {raw ? "Show formatted" : "Show raw"}
              </TextButton>
            ) : null}
            <CopyBodyButton text={displayedBody} />
          </div>
        ) : null}
        {tab === "body" ? (
          <div
            className={cn(
              "px-4 py-3 whitespace-pre-wrap break-words",
              body.empty
                ? "text-ui text-muted-foreground"
                : "font-mono text-xs leading-[18px] text-foreground",
            )}
          >
            {displayedBody}
          </div>
        ) : (
          <div className="flex flex-col pb-2">
            {response.headers.map((header, index) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- repeated header names such as Set-Cookie need the index
                key={`${header.name}-${index}`}
                className="flex w-full gap-3 border-b border-shell-divider px-4 py-2 font-mono text-xs leading-[18px]"
              >
                <span className="w-2/5 shrink-0 break-all text-muted-foreground">
                  {header.name}
                </span>
                <span className="min-w-0 flex-1 break-all text-foreground">{header.value}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
