import type { RecallView as RecallViewModel } from "@t3tools/shared/commandViews/types";
import { useGT, plural, part } from "gt-react";
import { HistoryIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

interface RecallRow {
  readonly key: string;
  readonly title: string;
  readonly detail: string | undefined;
  readonly ts: string;
  readonly snippet: string;
}

// recall wraps each matched term in guillemets; they are search markup, not part of the text.
const stripMatchMarks = (text: string) => text.replaceAll("«", "").replaceAll("»", "");

function rowsOf(view: RecallViewModel): ReadonlyArray<RecallRow> {
  if (view.view === "recall.turns") {
    return view.passages.map((passage, index) => ({
      key: `${passage.session}-${passage.ts}-${index}`,
      title: passage.repo ?? passage.session,
      detail: passage.branch,
      ts: passage.ts,
      snippet: passage.text,
    }));
  }
  return view.sessions.map((session) => ({
    key: session.id,
    title: session.id,
    detail: undefined,
    ts: session.last,
    snippet: stripMatchMarks(session.shown[0]?.snippet ?? ""),
  }));
}

export function RecallView({ view }: { readonly view: RecallViewModel }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const rows = rowsOf(view);
  const sessionCount =
    view.view === "recall.turns"
      ? new Set(view.passages.map((passage) => passage.session)).size
      : view.sessions.length;
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground">
        {view.view === "recall.turns" ? (
          <span>
            {gt`${plural({ passages: view.passages.length }, { one: part`${{ passages: view.passages.length }} passage`, other: part`${{ passages: view.passages.length }} passages` })} from ${plural({ sessions: sessionCount }, { one: part`${{ sessions: sessionCount }} session`, other: part`${{ sessions: sessionCount }} sessions` })}`}
          </span>
        ) : (
          <span>
            {gt`${plural({ count: sessionCount }, { one: part`${{ count: sessionCount }} session`, other: part`${{ count: sessionCount }} sessions` })}`}
          </span>
        )}
        <span aria-hidden className="text-muted-foreground/60">
          ·
        </span>
        <span>
          {gt`${plural({ count: view.sessionsSearched }, { one: part`${{ count: view.sessionsSearched }} session searched`, other: part`${{ count: view.sessionsSearched }} sessions searched` })}`}
        </span>
      </div>
      {rows.length > 0 ? (
        <ul className="flex flex-col">
          {rows.map((row) => (
            <li key={row.key} className="flex min-w-0 flex-col gap-0.5 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <HistoryIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
                <span className="min-w-0 truncate text-foreground/90">{row.title}</span>
                {row.detail ? (
                  <span className="min-w-0 shrink-[2] truncate font-mono text-muted-foreground">
                    {row.detail}
                  </span>
                ) : null}
                <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                  {formatDayAwareTimestamp(row.ts, timestampFormat) || row.ts}
                </span>
              </div>
              {row.snippet ? (
                <p className="line-clamp-2 ps-5.5 leading-relaxed text-muted-foreground">
                  {row.snippet}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
