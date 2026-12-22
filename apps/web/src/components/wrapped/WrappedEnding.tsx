import type { WrappedSummary } from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { focusedClipboard } from "../../threadPopoutStore";
import { Button } from "../ui/button";
import { WrappedLine, WrappedTitle } from "./cards";
import { useWrappedFormat } from "./format";
import { FamilyIcon, NAMED_FAMILIES } from "./models";
import { drawShareImage, type ShareImageText } from "./shareImage";

interface ShareImage {
  readonly blob: Blob;
  readonly url: string;
}

const FILE_NAME = "t3-code-wrapped.png";

async function copyPng(blob: Blob): Promise<boolean> {
  try {
    if (window.desktopBridge) {
      await window.desktopBridge.writeClipboardPng(new Uint8Array(await blob.arrayBuffer()));
    } else {
      await focusedClipboard().write([new ClipboardItem({ "image/png": blob })]);
    }
    return true;
  } catch {
    return false;
  }
}

function useShareText(summary: WrappedSummary): ShareImageText {
  const gt = useGT();
  const format = useWrappedFormat();
  const { unit, since, agentsAtOnce, agentMinutesPerPrompt, busiestDay, launches, hours } = summary;
  const rank = (topPercent: number) => gt`Top ${{ percent: format.topPercent(topPercent) }}`;
  const main = summary.mainModel?.ranking[0];
  const sameDay = launches?.filter((launch) => launch.daysAfter <= 0).length ?? 0;
  const day = since && (unit === "month" ? format.period(since, unit) : format.day(since));
  const stats = [
    day && {
      value: format.count(summary.prompts),
      label: gt`prompts since ${{ day }}`,
      rank: null,
    },
    summary.settledThreads >= 20 && {
      value: format.count(summary.settledThreads),
      label: gt({ context: "label under a number of finished threads" })`threads done`,
      rank: null,
    },
    agentsAtOnce && {
      value: format.count(agentsAtOnce.value),
      label: gt({ context: "label under a number" })`agents at once`,
      rank: rank(agentsAtOnce.topPercent),
    },
    agentMinutesPerPrompt && {
      value: format.duration(agentMinutesPerPrompt.value, "long"),
      label: gt({ context: "label under a duration" })`of agent work per prompt`,
      rank: rank(agentMinutesPerPrompt.topPercent),
    },
    busiestDay && {
      value: format.count(busiestDay.value),
      label: gt({ context: "label under a number" })`prompts on my busiest day`,
      rank: rank(busiestDay.topPercent),
    },
    sameDay > 1 && {
      value: format.count(sameDay),
      label: gt({ context: "label under a number" })`new models by day one`,
      rank: null,
    },
    summary.models > 1 && {
      value: format.count(summary.models),
      label: gt({ context: "label under a number" })`models used`,
      rank: null,
    },
    hours && {
      value: format.clock(hours.busiest),
      label: gt({ context: "label under a time of day" })`my busiest hour`,
      rank: null,
    },
  ].filter((stat) => !!stat);
  return {
    title: gt`My year in T3 Code`,
    mainModel: main
      ? {
          ...main.model,
          line: gt`was my main model for ${plural({ days: main.days }, { one: part`${{ days: main.days }} day`, other: part`${{ days: main.days }} days` })}`,
        }
      : null,
    periodLabels: (summary.families ?? []).map(({ start }) => format.period(start, unit, "short")),
    stats: stats.slice(0, 4),
  };
}

export function WrappedEnding({
  summary,
  onRestart,
}: {
  readonly summary: WrappedSummary;
  readonly onRestart: () => void;
}) {
  const gt = useGT();
  const text = useShareText(summary);
  const logosRef = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<ShareImage | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const textKey = JSON.stringify(text);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws on a canvas, which is outside React, and frees the image it made
  useEffect(() => {
    let current = true;
    let url: string | null = null;
    const logos = new Map(
      Array.from(logosRef.current?.querySelectorAll("svg") ?? [], (logo, index) => [
        NAMED_FAMILIES[index]!,
        logo,
      ]),
    );
    void drawShareImage(summary, JSON.parse(textKey) as ShareImageText, logos).then((canvas) =>
      canvas.toBlob((blob) => {
        if (!current || !blob) return;
        url = URL.createObjectURL(blob);
        setImage({ blob, url });
      }, "image/png"),
    );
    return () => {
      current = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [summary, textKey]);

  const save = () => {
    if (!image) return;
    const anchor = document.createElement("a");
    anchor.href = image.url;
    anchor.download = FILE_NAME;
    anchor.click();
  };
  const alt = [
    text.title,
    ...(text.mainModel ? [`${text.mainModel.name} ${text.mainModel.line}`] : []),
    ...text.stats.map(({ value, label, rank }) =>
      rank ? `${value} ${label}, ${rank}` : `${value} ${label}`,
    ),
  ].join(". ");

  return (
    <div className="grid size-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)_auto] gap-4 @3xl/wrapped:grid-cols-[minmax(0,36fr)_minmax(0,54fr)] @3xl/wrapped:grid-rows-1 @3xl/wrapped:items-center @3xl/wrapped:gap-12 @6xl/wrapped:gap-20">
      <div ref={logosRef} hidden>
        {NAMED_FAMILIES.map((family) => (
          <FamilyIcon key={family} family={family} />
        ))}
      </div>
      <div className="relative h-full min-h-0 @3xl/wrapped:order-1">
        {image ? (
          <img
            src={image.url}
            alt={alt}
            className="absolute inset-0 m-auto max-h-full max-w-full rounded-xl shadow-2xl"
          />
        ) : null}
      </div>
      <div>
        <WrappedTitle>
          <T>See you next year.</T>
        </WrappedTitle>
        <WrappedLine>
          <T>Probably with different models.</T>
        </WrappedLine>
        <div className="mt-3 flex flex-wrap gap-2 @3xl/wrapped:mt-7">
          <Button
            size="lg"
            disabled={!image}
            onClick={() => {
              if (image) void copyPng(image.blob).then(setCopied);
            }}
          >
            <T>Copy image</T>
          </Button>
          <Button size="lg" variant="outline" disabled={!image} onClick={save}>
            <T>Save image</T>
          </Button>
          <Button size="lg" variant="outline" onClick={onRestart}>
            <T>Start over</T>
          </Button>
        </div>
        <p role="status" className="mt-2 min-h-6 text-sm text-(--wrapped-soft)">
          {copied === null
            ? null
            : copied
              ? gt({ context: "an image was copied" })`Copied.`
              : gt`This browser blocked copying. Save the image instead.`}
        </p>
      </div>
    </div>
  );
}
