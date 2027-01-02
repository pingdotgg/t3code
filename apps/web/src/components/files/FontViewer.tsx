import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  fontSample,
  readFontDetails,
  splitByCoverage,
  type FontDetails,
} from "@t3tools/client-runtime/font-details";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { getMessages, useMessages, msg, T, useGT } from "gt-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

import { ANCHORED_COPY_TOAST_TIMEOUT_MS } from "~/components/ui/anchoredCopyToast";
import { Input } from "~/components/ui/input";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { anchoredToastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { textDirection } from "~/textDirection";

import { FileSurfaceLoading } from "./fileSurfaceChrome";

const MAX_FONT_BYTES = 10 * 1024 * 1024;
const CODE_SAMPLE = "0O 1lI| => != === </>";
const SAMPLE_SIZES = [12, 16, 24, 40, 64];
// Symbol fonts hold 10,000+ characters, so cells mount in pages as the grid scrolls.
const CHARACTERS_PER_PAGE = 300;

interface LoadedFont {
  readonly bytes: ArrayBuffer;
  /** Null when the browser can draw the font but its tables cannot be read. */
  readonly details: FontDetails | null;
}

async function readFont(src: string, signal: AbortSignal): Promise<LoadedFont> {
  const m = await getMessages();
  const response = await fetch(src, { signal });
  if (!response.ok) throw new Error(m(msg("The font could not be loaded.")));
  if (Number(response.headers.get("content-length")) > MAX_FONT_BYTES)
    throw new Error(m(msg("Font previews are limited to 10 MB.")));
  const reader = response.body?.getReader();
  if (!reader) throw new Error(m(msg("The font is unavailable.")));
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_FONT_BYTES) throw new Error(m(msg("Font previews are limited to 10 MB.")));
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = await new Blob(chunks).arrayBuffer();
  // The browser's font sanitizer rejects damaged files before anything else parses them.
  await new FontFace("file-preview", bytes).load();
  return { bytes, details: readFontDetails(bytes) };
}

/** Text in the previewed font. Characters it lacks are faded, not passed off as part of it. */
function FontText(props: { readonly text: string; readonly details: FontDetails | null }) {
  const gt = useGT();
  if (!props.details) return props.text;
  return splitByCoverage(props.text, props.details.supported).map((run) =>
    run.covered ? (
      run.text
    ) : (
      <SharedTooltipTrigger
        key={run.start}
        label={gt`Not in this font`}
        render={
          <span className="font-sans opacity-30" style={{ fontVariationSettings: "normal" }} />
        }
      >
        {run.text}
      </SharedTooltipTrigger>
    ),
  );
}

function CharacterPage(props: {
  readonly characters: readonly string[];
  readonly onCopy: (character: string, anchor: HTMLElement) => void;
}) {
  return props.characters.map((character) => {
    const code = `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
    return (
      <SharedTooltipTrigger
        key={character}
        label={code}
        render={
          <button
            type="button"
            aria-label={code}
            className="grid aspect-square place-items-center overflow-hidden rounded-md text-xl leading-none outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={(event) => props.onCopy(character, event.currentTarget)}
          />
        }
      >
        {character}
      </SharedTooltipTrigger>
    );
  });
}

function GridEnd(props: {
  readonly scroll: RefObject<HTMLDivElement | null>;
  readonly onNear: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const handleNear = useEffectEvent(props.onNear);
  const { scroll } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe the end of the grid to mount the next page of characters before it scrolls into view.
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) handleNear();
      },
      { root: scroll.current, rootMargin: "800px" },
    );
    observer.observe(end.current!);
    return () => observer.disconnect();
  }, [scroll]);
  return <div ref={end} />;
}

function CharacterGrid(props: {
  readonly characters: readonly string[];
  readonly style: CSSProperties;
  readonly scroll: RefObject<HTMLDivElement | null>;
}) {
  const m = useMessages();
  const { characters } = props;
  const [pages, setPages] = useState(1);
  const { copyToClipboard } = useCopyToClipboard<HTMLElement>({
    onCopy: (anchor) =>
      anchoredToastManager.add({
        positionerProps: { anchor },
        timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
        title: m(msg("Copied")),
      }),
    onError: (error, anchor) =>
      anchoredToastManager.add({
        type: "error",
        positionerProps: { anchor },
        title: m(msg("Failed to copy")),
        description: error.message,
      }),
  });
  return (
    <>
      <div
        dir="ltr"
        className="grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-px"
        style={props.style}
      >
        {Array.from({ length: pages }, (_, page) => (
          <CharacterPage
            key={page}
            characters={characters.slice(
              page * CHARACTERS_PER_PAGE,
              (page + 1) * CHARACTERS_PER_PAGE,
            )}
            onCopy={copyToClipboard}
          />
        ))}
      </div>
      {pages * CHARACTERS_PER_PAGE < characters.length ? (
        <GridEnd key={pages} scroll={props.scroll} onNear={() => setPages(pages + 1)} />
      ) : null}
    </>
  );
}

function FontSpecimen(props: LoadedFont & { readonly name: string }) {
  const { bytes, details } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const scroll = useRef<HTMLDivElement>(null);
  const family = `file-preview-${useId().replace(/\W/g, "")}`;
  const [view, setView] = useState<"samples" | "characters">("samples");
  const [text, setText] = useState("");
  const [axisValues, setAxisValues] = useState<Record<string, number>>({});
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register the font with the document that shows it, which is another window in a popped-out thread.
  useLayoutEffect(() => {
    const owner = scroll.current!.ownerDocument;
    const face = new (owner.defaultView ?? window).FontFace(family, bytes);
    owner.fonts.add(face);
    return () => void owner.fonts.delete(face);
  }, [bytes, family]);

  const axes = details?.axes ?? [];
  const fontStyle: CSSProperties = {
    fontFamily: `${family}, var(--font-sans)`,
    ...(axes.length > 0 && {
      fontVariationSettings: axes
        .map((axis) => `"${axis.tag}" ${axisValues[axis.tag] ?? axis.default}`)
        .join(", "),
    }),
  };
  const title = details?.family || props.name;
  const drawsTitle = !details || [...title].every(details.supported);
  const letters = !details || details.hasLetters;
  const count = details ? new Intl.NumberFormat(locale).format(details.characters.length) : null;
  const sample = text || fontSample(gt`The quick brown fox jumps over the lazy dog.`, details);
  const showCharacters = details !== null && (!letters || view === "characters");

  return (
    <div ref={scroll} className="@container min-h-0 flex-1 overflow-y-auto">
      <div className="px-7 py-8">
        <h1
          dir="auto"
          className={
            drawsTitle
              ? "text-2xl leading-tight wrap-anywhere @sm:text-4xl"
              : "text-2xl font-semibold wrap-anywhere"
          }
          style={drawsTitle ? fontStyle : undefined}
        >
          {title}
        </h1>
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>
            {details ? `${axes.length > 0 ? gt`Variable font` : details.style} · ` : null}
            {formatAttachmentSize(bytes.byteLength, m, locale)}
          </span>
          {axes.map((axis) => {
            const value = axisValues[axis.tag] ?? axis.default;
            const progress = (value - axis.min) / (axis.max - axis.min);
            return (
              <label key={axis.tag} className="flex items-center gap-2">
                {axis.name}
                <input
                  type="range"
                  className="settings-slider w-28"
                  min={axis.min}
                  max={axis.max}
                  // Fractional limits, such as a 62.5 to 100 width, are unreachable in whole steps.
                  step={
                    axis.max - axis.min <= 20
                      ? 0.01
                      : Number.isInteger(axis.min) && Number.isInteger(axis.max)
                        ? 1
                        : 0.1
                  }
                  value={value}
                  style={
                    {
                      "--settings-slider-progress": `${progress * 100}%`,
                      "--settings-slider-fill-offset": `${0.5 - progress}rem`,
                    } as CSSProperties
                  }
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value);
                    setAxisValues((values) => ({ ...values, [axis.tag]: next }));
                  }}
                />
                <output className="min-w-[3ch] text-foreground">{value}</output>
              </label>
            );
          })}
        </div>
        {!details || details.hasLatin ? (
          <p dir="ltr" className="mt-6 text-2xl leading-snug wrap-anywhere" style={fontStyle}>
            <FontText text="ABCDEFGHIJKLMNOPQRSTUVWXYZ" details={details} />
            <br />
            <FontText text="abcdefghijklmnopqrstuvwxyz" details={details} />
            <br />
            <FontText text="0123456789 !?&@#%(){}[]" details={details} />
            {details?.monospace ? (
              <>
                <br />
                <FontText text={CODE_SAMPLE} details={details} />
              </>
            ) : null}
          </p>
        ) : null}
        {details && letters ? (
          <ToggleGroup
            aria-label={gt`Font preview`}
            className="mt-6"
            value={[view]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "samples" || value === "characters") setView(value);
            }}
          >
            <Toggle value="samples">
              <T context="sample lines of text in a font">Samples</T>
            </Toggle>
            <Toggle value="characters">
              <T>Characters</T>
              <span className="text-muted-foreground tabular-nums">{count}</span>
            </Toggle>
          </ToggleGroup>
        ) : details ? (
          <p className="mt-6 flex gap-1.5 text-xs">
            <T>Characters</T>
            <span className="text-muted-foreground tabular-nums">{count}</span>
          </p>
        ) : null}
        <div className="mt-4">
          {showCharacters ? (
            <CharacterGrid characters={details.characters} style={fontStyle} scroll={scroll} />
          ) : (
            <>
              <Input
                aria-label={gt`Sample text`}
                placeholder={gt`Type your own text`}
                value={text}
                onChange={(event) => setText(event.currentTarget.value)}
              />
              {SAMPLE_SIZES.map((size) => (
                <div key={size} className="mt-7">
                  <div className="mb-1.5 font-mono text-xs text-muted-foreground">{size} px</div>
                  <p
                    dir={textDirection(sample)}
                    className="leading-snug whitespace-pre-wrap wrap-anywhere"
                    style={{ ...fontStyle, fontSize: size }}
                  >
                    <FontText text={sample} details={details} />
                  </p>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function FontViewer(props: {
  readonly src: string;
  readonly name: string;
  readonly onLoad?: () => void;
}) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const handleLoad = useEffectEvent(() => props.onLoad?.());
  const gt = useGT();
  const [font, setFont] = useState<LoadedFont | null>(null);
  const [error, setError] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the font from its URL and abort the request and timeout when the source changes or unmounts.
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      setError(readMessages()(msg("The font took too long to load.")));
      controller.abort();
    }, 30_000);
    void readFont(props.src, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setFont(value);
        handleLoad();
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(
            thrownErrorMessage(cause, readMessages()) ??
              readMessages()(msg("The font is damaged or unsupported.")),
          );
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [props.src]);
  if (error)
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
      >
        <p className="text-sm font-medium">
          <T>No preview for this file</T>
        </p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {gt`${{ error }} Save it to open in another app.`}
        </p>
      </div>
    );
  if (!font) return <FileSurfaceLoading />;
  return <FontSpecimen {...font} name={props.name} />;
}
