/* oxlint-disable shadcn/no-unknown-classes -- the story's own stylesheet is in styles.ts */

import { T, useGT } from "gt-react";
import { ChevronLeftIcon, CopyIcon, DownloadIcon, RotateCwIcon, ShareIcon } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import {
  captionSize,
  clamp,
  finaleLayout,
  MIN_GRID_WIDTH,
  type Vp,
} from "@t3tools/client-runtime/state/wrapped-stage";
import {
  type CardFrame,
  exportFilename,
  fit,
  measure,
  type Scene,
} from "@t3tools/client-runtime/state/wrapped-scene";

export const cssVars = (vars: Record<string, string | number>): CSSProperties =>
  vars as unknown as CSSProperties;
export const d = (ms: number): CSSProperties => cssVars({ "--d": `${ms}ms` });

function SceneSvg({
  scene,
  id,
  label,
}: {
  readonly scene: Scene;
  readonly id: string;
  readonly label: string;
}) {
  const nodes: ReactNode[] = [];
  for (let i = 0; i < scene.prims.length; i++) {
    const p = scene.prims[i]!;
    const key = `${id}-p-${i}`;
    if (p.k === "rect") {
      nodes.push(
        <rect
          key={key}
          x={p.x}
          y={p.y}
          width={p.w}
          height={p.h}
          rx={Math.max(0, Math.min(p.r, p.w / 2, p.h / 2))}
          fill={p.fill}
        />,
      );
    } else if (p.k === "mark") {
      nodes.push(
        <g
          key={key}
          fill={p.fill}
          transform={`translate(${p.x} ${p.y}) scale(${p.scale}) translate(${-p.mark.x} ${-p.mark.y})`}
        >
          {p.mark.paths.map((path) => (
            <path key={path.d} {...path} />
          ))}
        </g>,
      );
    } else {
      nodes.push(
        <text
          key={key}
          x={p.x}
          y={p.y}
          fill={p.fill}
          fontSize={p.size}
          fontWeight={p.weight}
          letterSpacing={p.track * p.size}
          textAnchor={p.anchor}
        >
          {p.s}
        </text>,
      );
    }
  }
  return (
    <svg
      viewBox={`0 0 ${scene.W} ${scene.H}`}
      role="img"
      aria-label={label}
      /* WebKit otherwise widens small text after layout has measured it at full size. */
      textRendering="geometricPrecision"
    >
      {nodes}
    </svg>
  );
}

/** Hands the card to the app around a web view, where a page cannot download a file. */
export type ShareCardImage = (png: Blob, filename: string) => Promise<void>;

/** The share card with everything to do with it: frame, copy, save, back and replay. */
export function CardStage({
  year,
  vp,
  scene,
  caption,
  frame,
  setFrame,
  exportPng,
  shareImage,
  saveImage,
  onBack,
  onReplay,
  onClose,
}: {
  readonly year: number;
  readonly vp: Vp;
  readonly scene: Scene;
  /** A sentence over the card. It is not part of the picture. */
  readonly caption: string;
  readonly frame: CardFrame;
  readonly setFrame: (next: CardFrame) => void;
  readonly exportPng: () => Promise<Blob>;
  /** Replaces the download inside a phone app. */
  readonly shareImage?: ShareCardImage | undefined;
  /** Replaces copying where the app can save the card itself. */
  readonly saveImage?: ShareCardImage | undefined;
  readonly onBack: () => void;
  readonly onReplay: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { w, portrait } = vp;
  const { bar, cw, ch, cx, cy, edge, ctlBottom } = finaleLayout(vp);
  const [note, setNote] = useState<{ action: "copy" | "save"; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const noteTimer = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a note's timer must not outlive the card
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);

  const run = async (action: "copy" | "save", work: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    const ok = await work().then(
      (tell) => (tell ? true : null),
      () => false,
    );
    setBusy(false);
    if (ok === null) return;
    window.clearTimeout(noteTimer.current);
    setNote({ action, ok });
    noteTimer.current = window.setTimeout(() => setNote(null), 1800);
  };
  const save = () =>
    run("save", async () => {
      const png = await exportPng();
      if (shareImage) {
        await shareImage(png, exportFilename(year));
        return false;
      }
      const url = URL.createObjectURL(png);
      const link = Object.assign(document.createElement("a"), {
        href: url,
        download: exportFilename(year),
      });
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      return true;
    });
  const copyImage = () =>
    run("copy", async () => {
      if (saveImage) {
        await saveImage(await exportPng(), exportFilename(year));
        return false;
      }
      // Safari only takes a clipboard write whose blob is still a promise inside the click.
      const png = exportPng();
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      } catch {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": await png })]);
      }
      return true;
    });

  const gridEdge = portrait ? Math.min(edge, (w - MIN_GRID_WIDTH) / 2) : cx;
  const saveLabel = shareImage
    ? gt`Share`
    : bar
      ? gt`Save PNG`
      : gt({ context: "button, saves the share card" })`Save`;
  const copyLabel = saveImage
    ? gt({ context: "button, saves the share card" })`Save`
    : bar
      ? gt`Copy Image`
      : gt({ context: "button, copies the share card" })`Copy`;
  // On a narrow phone, long words leave icons alone.
  const widest = Math.max(
    ...[gt`Close`, copyLabel, saveLabel].map((label) => 42 + measure(label, 13, 500, 0)),
  );
  const iconsOnly = !bar && widest * 3 + 16 > w - 2 * gridEdge;
  const size = bar ? "lg" : "touch";
  const said = (action: "copy" | "save", label: string) =>
    note?.action === action
      ? note.ok
        ? action === "copy"
          ? gt`Copied`
          : gt`Saved`
        : gt`Failed`
      : iconsOnly
        ? null
        : label;

  const close = (
    <Button variant="secondary" size={size} onClick={onClose}>
      <T>Close</T>
    </Button>
  );
  const frames = (
    <div className="hz-themes" role="group" aria-label={gt`Card frame`}>
      {(
        [
          ["dark", "#0B0D12", gt({ context: "share card colour" })`Dark`],
          ["light", "#F4F2EC", gt({ context: "share card colour" })`Light`],
        ] as const
      ).map(([id, swatch, label]) => (
        <button
          key={id}
          type="button"
          aria-label={label}
          aria-pressed={frame === id}
          onClick={() => setFrame(id)}
        >
          <span className="hz-swatch" style={{ background: swatch }} />
          {bar ? label : null}
        </button>
      ))}
    </div>
  );
  const copy = (
    <Button
      variant="secondary"
      size={size}
      aria-label={saveImage ? gt`Save image` : gt`Copy Image`}
      onClick={() => void copyImage()}
    >
      {saveImage ? <DownloadIcon /> : <CopyIcon />}
      {said("copy", copyLabel)}
    </Button>
  );
  const saveButton = (
    <Button variant="secondary" size={size} aria-label={saveLabel} onClick={() => void save()}>
      {shareImage ? <ShareIcon /> : <DownloadIcon />}
      {said("save", saveLabel)}
    </Button>
  );

  return (
    <div className="hz-stage">
      <h2
        className="hz-abs"
        style={{
          left: cx,
          width: cw,
          top: cy - captionSize(vp) * 1.1 - Math.round(clamp(10, vp.h * 0.018, 18)),
          margin: 0,
          fontSize: fit(caption, captionSize(vp), 700, -0.05, cw),
          fontWeight: 700,
          lineHeight: 1.1,
          letterSpacing: "-0.05em",
          whiteSpace: "nowrap",
        }}
      >
        <span className="hz-mask">
          <span className="hz-up" style={d(260)}>
            {caption}
          </span>
        </span>
      </h2>
      <div className="hz-card-wrap" style={{ left: cx, top: cy }}>
        <div className="hz-card" style={{ width: cw, height: ch, borderRadius: 24 }}>
          <SceneSvg
            scene={scene}
            id={`card-${portrait ? "port" : "land"}-${frame}`}
            label={gt`T3 Code Wrapped ${{ year }} share card`}
          />
        </div>
      </div>
      {bar ? (
        <>
          <div className="hz-ctl-row hz-fade" style={{ left: edge, bottom: ctlBottom, ...d(620) }}>
            {close}
            {frames}
          </div>
          <div className="hz-ctl-row hz-fade" style={{ right: edge, bottom: ctlBottom, ...d(700) }}>
            {copy}
            {saveButton}
          </div>
        </>
      ) : (
        <div
          className="hz-ctl-grid hz-fade"
          style={{ left: gridEdge, right: gridEdge, top: cy + ch + 10, ...d(620) }}
        >
          <div className="hz-ctl-actions">
            {close}
            {copy}
            {saveButton}
          </div>
          <Button variant="secondary" size={size} aria-label={gt`Previous`} onClick={onBack}>
            <ChevronLeftIcon />
            {iconsOnly ? null : <T>Back</T>}
          </Button>
          {frames}
          <Button variant="secondary" size={size} aria-label={gt`Replay`} onClick={onReplay}>
            {iconsOnly ? null : <T>Replay</T>}
            <RotateCwIcon />
          </Button>
        </div>
      )}
    </div>
  );
}
