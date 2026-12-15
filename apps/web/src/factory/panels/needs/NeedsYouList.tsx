import { T, useMessages, Var } from "gt-react";
import { useState } from "react";

import { Button } from "../../../components/ui/button";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { useAnswerNeedAction } from "../../actions";
import type { PanelProps } from "../types";
import { needsYouItems, type NeedsYouItem, type NeedsYouKind } from "./needsYouItems";

const LINK =
  "inline-flex min-h-11 items-center underline decoration-arch-gold decoration-2 underline-offset-4 hover:text-arch-gold focus-visible:outline-2 focus-visible:outline-arch-gold";

export function NeedsYouList({ status, now }: PanelProps) {
  const { items, count, collected, incompleteSources, capped } = needsYouItems(status);
  return (
    <div>
      <p className="mt-2 text-sm tabular-nums">
        <T>
          Items needing your attention: <Var>{capped ? `${count}+` : count}</Var>
        </T>
      </p>
      {items.length > 0 ? (
        <ul className="mt-2 divide-y divide-arch-forest/20">
          {items.map((item) => (
            <NeedsYouEntry key={item.id} item={item} now={now} />
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-sm text-arch-forest/75">
          {collected && !incompleteSources ? <T>Nothing needs you</T> : <T>Not collected yet</T>}
        </p>
      )}
      {incompleteSources && items.length > 0 ? (
        <p className="mt-3 text-sm text-arch-forest/75">
          <T>Some items are missing because a source could not be read.</T>
        </p>
      ) : null}
      {capped ? (
        <p className="mt-3 text-sm text-arch-forest/75">
          <T>More jobs may need you because the reading is capped.</T>
        </p>
      ) : null}
    </div>
  );
}

function NeedsYouEntry({ item, now }: { readonly item: NeedsYouItem; readonly now: number }) {
  const messages = useMessages();
  const time =
    item.timestamp === null
      ? null
      : formatRelativeTimeLabel(new Date(item.timestamp).toISOString(), now, messages);

  return (
    <li className="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="arch-label text-xs text-arch-gold">{kindLabel(item.kind)}</span>
          <span className="text-xs text-arch-forest/75">
            {time === null ? (
              <T>Not collected yet</T>
            ) : item.timeLabel === "waiting" ? (
              <T>
                Waiting since <Var>{time}</Var>
              </T>
            ) : item.timeLabel === "checked" ? (
              <T>
                Checked <Var>{time}</Var>
              </T>
            ) : item.timeLabel === "started" ? (
              <T>
                Started <Var>{time}</Var>
              </T>
            ) : (
              <T>
                Updated <Var>{time}</Var>
              </T>
            )}
          </span>
        </div>
        <h3 className="mt-1 break-words text-sm font-medium">
          {item.title || <T>Not collected yet</T>}
        </h3>
        {item.project !== null ? (
          <p className="mt-1 break-words text-sm text-arch-forest/75">
            <T>
              Project: <Var>{item.project}</Var>
            </T>
          </p>
        ) : null}
        {item.crew !== null && item.kind === "blocked" ? (
          <p className="mt-1 break-words text-sm text-arch-forest/75">
            <T>
              Crew: <Var>{item.crew}</Var>
            </T>
          </p>
        ) : null}
      </div>
      {item.choices.length > 0 ? (
        <ChoiceButtons item={item} />
      ) : item.href === null ? (
        <p className="text-sm text-arch-forest/75">
          <T>Not collected yet</T>
        </p>
      ) : item.href === "#jobs" ? (
        <a className={LINK} href={item.href}>
          <T>View jobs</T>
        </a>
      ) : (
        <a className={LINK} href={item.href} target="_blank" rel="noreferrer">
          {item.kind === "sign-in" ? (
            <T>Open sign-in page</T>
          ) : item.kind === "top-up" ? (
            <T>Open top-up page</T>
          ) : (
            <T>Open item</T>
          )}
        </a>
      )}
    </li>
  );
}

function kindLabel(kind: NeedsYouKind) {
  switch (kind) {
    case "blind-pick":
      return <T>Blind pick</T>;
    case "decision":
      return <T>Decision</T>;
    case "sign-in":
      return <T>Sign-in</T>;
    case "top-up":
      return <T>Top-up</T>;
    case "blocked":
      return <T>Blocked job</T>;
  }
}

function ChoiceButtons({ item }: { readonly item: NeedsYouItem }) {
  const action = useAnswerNeedAction();
  const [message, setMessage] = useState<"saved" | "unavailable" | "failed" | null>(null);

  const choose = async (answer: string) => {
    const result = await action.run({ id: item.id, answer });
    setMessage(result.ok ? "saved" : result.reason);
  };

  return (
    <div className="flex flex-wrap gap-2">
      {item.choices.map((choice) => (
        <Button
          key={choice}
          variant="outline"
          size="xl"
          className="min-h-11"
          disabled={!action.available || action.pending}
          onClick={() => void choose(choice)}
        >
          <T>
            Choose <Var>{choice}</Var>
          </T>
        </Button>
      ))}
      <p className="basis-full text-sm text-arch-forest/75" role="status">
        {message === "saved" ? (
          <T>Answer saved. The list will update after the next reading.</T>
        ) : message === "failed" ? (
          <T>The answer could not be saved.</T>
        ) : message === "unavailable" || !action.available ? (
          <T>Answering is not available yet.</T>
        ) : action.pending ? (
          <T>Saving answer.</T>
        ) : null}
      </p>
    </div>
  );
}
