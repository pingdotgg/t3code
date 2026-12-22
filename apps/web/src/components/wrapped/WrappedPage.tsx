import type { EnvironmentId, WrappedSummary } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { type CSSProperties, useEffect, useEffectEvent, useState } from "react";
import "@fontsource-variable/funnel-display";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useWrappedEnvironments } from "../../state/wrapped";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { getAppModalReturnThreadTarget } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Highlight, type WrappedCard, wrappedCards, WrappedLine, WrappedTitle } from "./cards";
import { useWrappedFormat } from "./format";
import { WrappedEnding } from "./WrappedEnding";

const NEUTRAL_HUE = 262;

/** Dark whatever the app's theme is, and the theme's own controls follow. */
const pageColors = (hue: number) => {
  const ink = `oklch(0.97 0.01 ${hue})`;
  const background = `oklch(0.265 0.055 ${hue})`;
  const line = `oklch(0.45 0.06 ${hue})`;
  const soft = `oklch(0.84 0.035 ${hue})`;
  return {
    "--wrapped-ink": ink,
    "--wrapped-soft": soft,
    "--wrapped-line": line,
    "--wrapped-muted": `oklch(0.6 0.08 ${hue})`,
    "--wrapped-highlight": "oklch(0.92 0.1 88)",
    "--background": background,
    "--foreground": ink,
    "--popover": background,
    "--primary": ink,
    "--primary-foreground": background,
    "--ring": "oklch(0.92 0.1 88)",
    "--contrast-foreground": ink,
    "--contrast-muted-foreground": soft,
    "--contrast-input": line,
    "--contrast-border": line,
    "--contrast-accent": `oklch(0.36 0.06 ${hue})`,
  } as CSSProperties;
};

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function WrappedPage() {
  const gt = useGT();
  const environments = useWrappedEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const [openedFrom] = useState(getAppModalReturnThreadTarget);
  // The computer picked here, else the one the reader came from, else their main one.
  const environment =
    [
      selectedId,
      openedFrom?.kind === "server" ? openedFrom.threadRef.environmentId : null,
      primaryId,
    ]
      .map((id) => environments.find((candidate) => candidate.environmentId === id))
      .find(Boolean) ?? environments[0];
  const query = useEnvironmentQuery(
    environment
      ? serverEnvironment.wrapped({
          environmentId: environment.environmentId,
          input: { timeZone: TIME_ZONE },
        })
      : null,
  );
  const picker =
    environments.length > 1 && environment ? (
      <Select
        value={environment.environmentId}
        onValueChange={(value) => setSelectedId(value as EnvironmentId)}
      >
        <SelectTrigger
          aria-label={gt`Computer`}
          size="compact"
          variant="ghost"
          className="w-auto min-w-0"
        >
          <SelectValue>{environment.label}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {environments.map(({ environmentId, label }) => (
            <SelectItem key={environmentId} value={environmentId}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;

  return (
    <AppRouteModal label={gt`T3 Code Wrapped`}>
      {query.data ? (
        <WrappedDeck key={environment?.environmentId} summary={query.data} controls={picker} />
      ) : (
        <WrappedFrame hue={NEUTRAL_HUE} controls={picker}>
          <div className="m-auto flex flex-col items-center gap-4 text-center">
            {!environment ? (
              <p>
                <T>Connect to a computer with a newer T3 Code to see its year.</T>
              </p>
            ) : query.error ? (
              <>
                <p>{query.error}</p>
                <Button variant="outline" onClick={query.refresh}>
                  <T>Try again</T>
                </Button>
              </>
            ) : (
              <Spinner className="size-6" />
            )}
          </div>
        </WrappedFrame>
      )}
    </AppRouteModal>
  );
}

function WrappedFrame({
  hue,
  progress,
  controls,
  children,
}: {
  readonly hue: number;
  readonly progress?: React.ReactNode;
  readonly controls: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  return (
    <div
      style={pageColors(hue)}
      className="@container/wrapped flex min-h-0 flex-1 flex-col bg-background text-foreground transition-[background-color] duration-700 motion-reduce:transition-none"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 ps-5 pe-2 @3xl/wrapped:ps-12 @6xl/wrapped:ps-16">
        <div className="flex min-w-0 flex-1 gap-1">{progress}</div>
        {controls}
        <AppRouteModalClose />
      </header>
      <div className="flex min-h-0 flex-1 px-5 pt-2 pb-5 @3xl/wrapped:px-12 @6xl/wrapped:px-16 @3xl/wrapped:pb-8">
        {children}
      </div>
    </div>
  );
}

function WrappedDeck({
  summary,
  controls,
}: {
  readonly summary: WrappedSummary;
  readonly controls: React.ReactNode;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  // 0 is the opening and one past the last card is the ending.
  const [position, setPosition] = useState(0);
  const cards = wrappedCards(summary);
  const end = cards.length + 1;
  const card: WrappedCard | undefined = cards[position - 1];
  const go = (to: number) => setPosition(Math.min(end, Math.max(0, to)));

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (cards.length === 0 || isCommandPaletteOpen()) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    go(position + step);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener, so arrow keys work wherever focus is and before the app's own shortcuts
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  if (cards.length === 0) {
    return (
      <WrappedFrame hue={NEUTRAL_HUE} controls={controls}>
        <p className="m-auto max-w-sm text-center text-balance">
          <T>There isn't enough history on this computer for a Wrapped yet.</T>
        </p>
      </WrappedFrame>
    );
  }

  return (
    <WrappedFrame
      hue={card?.hue ?? NEUTRAL_HUE}
      controls={controls}
      progress={cards.map(({ id }, index) => (
        <button
          key={id}
          type="button"
          aria-label={gt`Card ${{ number: index + 1 }}`}
          aria-current={position === index + 1 ? "step" : undefined}
          onClick={() => go(index + 1)}
          className="group flex-1 cursor-pointer rounded-sm py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <span
            className={cn(
              "block h-[3px] rounded-full transition-colors duration-300",
              index < position ? "bg-(--wrapped-ink)" : "bg-(--wrapped-line)",
            )}
          />
        </button>
      ))}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        <div
          key={card?.id ?? position}
          aria-live="polite"
          className="min-h-0 flex-1 transition-opacity duration-300 starting:opacity-0 motion-reduce:transition-none"
        >
          {card ? (
            card.content
          ) : position === 0 ? (
            <div className="flex h-full flex-col items-start justify-center">
              <WrappedTitle>
                <T>
                  Your year in <Highlight>T3 Code</Highlight>.
                </T>
              </WrappedTitle>
              <WrappedLine>
                <T>A quick look at how you actually used it.</T>
              </WrappedLine>
              <div className="mt-7">
                <Button size="lg" onClick={() => go(1)}>
                  <T context="button that opens the first card">Start</T>
                </Button>
              </div>
            </div>
          ) : (
            <WrappedEnding summary={summary} onRestart={() => go(1)} />
          )}
        </div>
        {card ? (
          <footer className="flex shrink-0 items-center gap-2">
            <span className="me-auto hidden text-sm text-(--wrapped-soft) @xl/wrapped:block">
              {card.compared ? (
                <T>
                  <Var>{format.period(summary.comparedFrom, "day", "short")}</Var> to{" "}
                  <Var>{format.period(summary.comparedTo, "day", "short")}</Var>
                </T>
              ) : null}
            </span>
            <Button
              size="lg"
              variant="outline"
              onClick={() => go(position - 1)}
              className="flex-1 @xl/wrapped:flex-none"
            >
              <T>Back</T>
            </Button>
            <Button
              size="lg"
              onClick={() => go(position + 1)}
              className="flex-2 @xl/wrapped:flex-none"
            >
              <T>Next</T>
            </Button>
          </footer>
        ) : null}
      </div>
    </WrappedFrame>
  );
}
