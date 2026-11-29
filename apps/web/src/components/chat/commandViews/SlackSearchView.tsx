import type { SlackSearchView as SlackSearchViewModel } from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";
import { HashIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

// The gateway wraps Slack-authored text in <untrusted …> markers for the model; a person reading
// the result should not see them.
const stripUntrustedMarkers = (text: string) => text.replace(/<\/?untrusted[^>]*>/g, "");

function slackTimestamp(ts: string): string | undefined {
  const date = new Date(Number(ts) * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function SlackSearchView({ view }: { readonly view: SlackSearchViewModel }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (
    <div className="space-y-1.5">
      <div className="text-muted-foreground">
        {gt("{count, plural, one {# message} other {# messages}}", { count: view.messages.length })}
      </div>
      {view.messages.length > 0 ? (
        <ul className="flex flex-col">
          {view.messages.map((message) => {
            const iso = slackTimestamp(message.ts);
            const user = message.user && stripUntrustedMarkers(message.user);
            return (
              <li
                key={`${message.ts}-${message.channel ?? ""}`}
                className="flex min-w-0 flex-col gap-0.5 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <HashIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
                  {message.channel ? (
                    <span className="shrink-0 text-muted-foreground">{message.channel}</span>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
                    {user}
                  </span>
                  {message.replyCount ? (
                    <span className="shrink-0 text-muted-foreground">
                      {gt("{count, plural, one {# reply} other {# replies}}", {
                        count: message.replyCount,
                      })}
                    </span>
                  ) : null}
                  {iso ? (
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {formatDayAwareTimestamp(iso, timestampFormat)}
                    </span>
                  ) : null}
                </div>
                <p className="line-clamp-2 ps-5.5 leading-relaxed text-muted-foreground">
                  {stripUntrustedMarkers(message.text)}
                </p>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
