import type { Instance } from "img-fx";

import { getClientSettings } from "~/hooks/useSettings";

type Engine = typeof import("img-fx");
type Cover = ReturnType<typeof createCover>;

/** Media that arrives sooner than this shows without the effect. */
const WAIT_MS = 300;
/** Lets the next element, or the next step of the same upload, take the cover over. */
const HANDOFF_MS = 120;
/** A generated image reaches the chat with the answer, after its tool call ends. */
const GENERATED_HANDOFF_MS = 120_000;
const GENERATED_PREFIX = "generated:";
const REVEAL_TIMEOUT_MS = 5500;
const CARD_BG = { light: "#F5F5F5", dark: "#1B1B1B" };

const parked = new Map<unknown, Cover[]>();
let accelerated: boolean | undefined;

function supportsCover() {
  if (accelerated !== undefined) return accelerated;
  const gl = document
    .createElement("canvas")
    .getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  if (!gl) return (accelerated = false);
  // Chromium can still return SwiftShader here. Compiling the mosaic on the CPU
  // can block the chat for seconds, so keep the plain loading state instead.
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  accelerated =
    !info || !/swiftshader|llvmpipe/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return accelerated;
}

const isLoaded = (image: HTMLImageElement) => image.complete && image.naturalWidth > 0;

export const generatedImageWaitKey = (threadId: string) => GENERATED_PREFIX + threadId;

function createCover(host: HTMLElement) {
  const { ownerDocument } = host;
  const view = ownerDocument.defaultView ?? window;
  const layer = ownerDocument.createElement("span");
  const shaderCanvas = ownerDocument.createElement("canvas");
  layer.setAttribute("aria-hidden", "true");
  layer.className = "media-wait";
  layer.append(shaderCanvas);

  let engine: Engine | undefined;
  let instance: Instance | undefined;
  let image: HTMLImageElement | null = null;
  let revealing = false;
  let disposed = false;
  let timeout: number | undefined;

  // The full-screen viewer is dark in either theme, so ask the host and not the page.
  const currentMode = () => (host.closest(".dark") ? "dark" : "light");
  let mode: "light" | "dark" = currentMode();
  layer.style.backgroundColor = CARD_BG[mode];
  // A generated image can take minutes, long enough for the theme to change.
  const theme = new view.MutationObserver(() => {
    if (revealing || !layer.isConnected || currentMode() === mode) return;
    mode = currentMode();
    layer.style.backgroundColor = CARD_BG[mode];
    if (!engine || !instance) return;
    engine.setInstancePreset(instance, engine.PRESETS["pixels-organic"].modes[mode]);
    engine.setInstanceCardBg(instance, CARD_BG[mode]);
  });
  theme.observe(ownerDocument.documentElement, { attributeFilter: ["class"] });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    theme.disconnect();
    view.clearTimeout(timeout);
    resize.disconnect();
    visibility.disconnect();
    layer.remove();
    if (instance) engine?.destroyInstance(instance);
  };
  const fade = (duration = 250) => {
    if (disposed) return;
    if (!layer.isConnected) return dispose();
    // A failed image leaves the page while its cover settles into the still frame.
    resize.disconnect();
    layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration, fill: "forwards" }).onfinish =
      dispose;
  };
  const measure = () => {
    if (image) {
      // Image FX draws a cover crop. Fit the layer to the painted area for letterboxed images.
      const style = view.getComputedStyle(image);
      const { offsetWidth: w, offsetHeight: h, naturalWidth, naturalHeight } = image;
      const contain = style.objectFit === "contain" && naturalWidth > 0;
      const scale = Math.min(w / naturalWidth, h / naturalHeight);
      const width = contain ? Math.round(naturalWidth * scale) : w;
      const height = contain ? Math.round(naturalHeight * scale) : h;
      Object.assign(layer.style, {
        inset: "auto",
        left: `${image.offsetLeft + (w - width) / 2}px`,
        top: `${image.offsetTop + (h - height) / 2}px`,
        width: `${width}px`,
        height: `${height}px`,
        borderRadius: style.borderRadius,
      });
    }
    return { cssWidth: layer.offsetWidth, cssHeight: layer.offsetHeight };
  };
  const resize = new view.ResizeObserver(() => {
    if (!layer.isConnected) return;
    if (revealing || image?.isConnected === false) return dispose();
    const { cssWidth, cssHeight } = measure();
    if (instance) engine?.updateInstanceSize(instance, cssWidth, cssHeight);
  });
  const visibility = new view.IntersectionObserver((entries) => {
    const visible = entries.at(-1)?.isIntersecting ?? false;
    if (instance) engine?.setInstanceVisible(instance, visible);
  });

  const place = (target: HTMLElement) => {
    host = target;
    resize.disconnect();
    image = target.tagName === "IMG" ? (target as HTMLImageElement) : null;
    if (image) image.after(layer);
    else target.append(layer);
    measure();
    resize.observe(target);
    visibility.observe(layer);
  };

  void import("img-fx")
    .then((loaded) => {
      if (disposed) return;
      engine = loaded;
      instance = loaded.createInstance({
        ...measure(),
        canvas: shaderCanvas,
        preset: loaded.PRESETS["pixels-organic"].modes[mode],
        cardBg: CARD_BG[mode],
      });
    })
    .catch(() => fade());

  const reveal = async (loaded: HTMLImageElement) => {
    if (disposed) return;
    // A blocked decode or lost WebGL context must never leave the photo covered.
    timeout = view.setTimeout(dispose, REVEAL_TIMEOUT_MS);
    // Image FX uses .width and .height as source pixels. The displayed node
    // reports CSS dimensions, so give the shader a detached, intrinsic-size image.
    const source = new view.Image();
    source.referrerPolicy = loaded.referrerPolicy;
    if (loaded.crossOrigin !== null) source.crossOrigin = loaded.crossOrigin;
    source.src = loaded.currentSrc || loaded.src;
    try {
      await source.decode();
    } catch {
      return fade();
    }
    if (disposed) return;
    if (!engine || !instance) return fade();
    if (image !== loaded) place(loaded);
    const size = measure();
    engine.updateInstanceSize(instance, size.cssWidth, size.cssHeight);
    const canvas = ownerDocument.createElement("canvas");
    layer.append(canvas);
    instance.reveal = engine.createReveal({ ...size, canvas, shaderCanvas });
    // Observing starts with one report of the current size, which is not a resize.
    view.requestAnimationFrame(() => view.requestAnimationFrame(() => (revealing = true)));
    instance.reveal.startReveal({
      ...size,
      image: source,
      // The shader overscans the edges slightly. Blend back to the exact crop.
      onRevealComplete: () => fade(150),
    });
  };

  place(host);
  layer.animate([{ opacity: 0 }, { opacity: 1 }], 200);
  return { place, reveal, fade, dispose };
}

/** Covers `element` once it has been on screen for `WAIT_MS`. */
function coverAfterWait(element: HTMLElement, onCover: (cover: Cover) => void) {
  const view = element.ownerDocument.defaultView;
  if (
    !view ||
    !getClientSettings().usageDither ||
    view.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return () => {};
  let timer: number | undefined;
  const observer = new view.IntersectionObserver((entries) => {
    view.clearTimeout(timer);
    if (!entries.at(-1)?.isIntersecting) return;
    timer = view.setTimeout(() => {
      observer.disconnect();
      if (Math.min(element.offsetWidth, element.offsetHeight) < 24 || !supportsCover()) return;
      onCover(createCover(element));
    }, WAIT_MS);
  });
  observer.observe(element);
  return () => {
    view.clearTimeout(timer);
    observer.disconnect();
  };
}

function unpark(key: unknown, cover?: Cover) {
  const covers = parked.get(key);
  const index = cover ? (covers?.indexOf(cover) ?? -1) : 0;
  const taken = index < 0 ? undefined : covers?.splice(index, 1)[0];
  if (covers?.length === 0) parked.delete(key);
  return taken;
}

function parkCover(key: unknown, host: HTMLElement, cover: Cover) {
  parked.set(key, [...(parked.get(key) ?? []), cover]);
  window.setTimeout(() => {
    if (host.isConnected) {
      if (!unpark(key, cover)) return;
      const image = host.querySelector("img");
      if (image && isLoaded(image)) void cover.reveal(image);
      else cover.fade();
      return;
    }
    const generated = typeof key === "string" && key.startsWith(GENERATED_PREFIX);
    window.setTimeout(() => unpark(key, cover)?.dispose(), generated ? GENERATED_HANDOFF_MS : 0);
  }, HANDOFF_MS);
}

/**
 * Ref for an element that stands in for media still on its way: attach it while waiting, detach it
 * when the wait ends. `data-media-wait` names the wait, so the image that replaces the element can
 * take its cover with `takeMediaCover`.
 */
export function coverWhileWaiting(host: HTMLElement | null) {
  if (!host) return;
  const key = host.dataset.mediaWait ?? host;
  let cover = unpark(key);
  cover?.place(host);
  const cancel = cover
    ? undefined
    : coverAfterWait(host, (created) => {
        cover = created;
      });
  return () => {
    cancel?.();
    if (cover) parkCover(key, host, cover);
  };
}

function revealWhenLoaded(image: HTMLImageElement, currentCover: () => Cover | undefined) {
  const settle = () => {
    image.removeEventListener("load", settle);
    image.removeEventListener("error", settle);
    const cover = currentCover();
    if (isLoaded(image)) void cover?.reveal(image);
    else cover?.fade();
  };
  if (isLoaded(image)) return settle();
  image.addEventListener("load", settle);
  image.addEventListener("error", settle);
}

/** Moves the cover of a finished wait onto the image it was for, then dissolves into the image. */
export function takeMediaCover(image: HTMLImageElement, key: string) {
  const cover = unpark(key);
  if (!cover) return;
  cover.place(image);
  revealWhenLoaded(image, () => cover);
}

/** Ref for an `<img>` that may take time to load. One that loads promptly is left alone. */
export function coverWhileLoading(image: HTMLImageElement | null) {
  if (!image || isLoaded(image)) return;
  let cover: Cover | undefined;
  const cancel = coverAfterWait(image, (created) => {
    cover = created;
  });
  let failed = false;
  image.addEventListener("error", () => (failed = true), { once: true });
  revealWhenLoaded(image, () => {
    cancel();
    return cover;
  });
  return () => {
    cancel();
    if (!failed) cover?.dispose();
  };
}
