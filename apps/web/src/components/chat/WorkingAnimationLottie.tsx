import { ImagePlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import {
  fetchAndSanitizeLottieUrl,
  isSafeHttpUrl,
  parseLottieAnimationData,
  sanitizeLottieAnimationData,
} from "./workingAnimation.logic";

interface LottieAnimationInstance {
  play(): void;
  pause(): void;
  destroy(): void;
  addEventListener?(eventName: "DOMLoaded", callback: () => void): void;
  removeEventListener?(eventName: "DOMLoaded", callback: () => void): void;
}

interface LottiePlayerApi {
  loadAnimation(params: {
    container: Element;
    renderer: "svg";
    loop: boolean;
    autoplay: boolean;
    autoloadSegments?: boolean;
    animationData: Record<string, unknown>;
  }): LottieAnimationInstance;
}

function loadLottiePlayer(): Promise<LottiePlayerApi> {
  return import("lottie-web/build/player/lottie_light").then((mod) => {
    const candidate =
      (mod as { default?: LottiePlayerApi }).default ?? (mod as unknown as LottiePlayerApi);
    return candidate;
  });
}

function resolveLottieSource(data: string) {
  const inlineData = parseLottieAnimationData(data);
  const remoteUrl = inlineData === null && isSafeHttpUrl(data.trim()) ? data.trim() : null;
  return { inlineData, remoteUrl };
}

export function WorkingAnimationLottie({ data, className }: { data: string; className?: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [failedData, setFailedData] = useState<string | null>(null);
  const source = resolveLottieSource(data);
  const unsupported = source.inlineData === null && source.remoteUrl === null;
  const loadFailed = unsupported || failedData === data;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts and pauses the imperative lottie-web SVG player based on visibility and reduced motion
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { inlineData, remoteUrl } = resolveLottieSource(data);
    if (inlineData === null && remoteUrl === null) return;

    let cancelled = false;
    const abortController = new AbortController();
    let instance: LottieAnimationInstance | null = null;
    let intersecting = true;
    const ownerWindow = container.ownerDocument.defaultView ?? window;
    const reducedMotion = ownerWindow.matchMedia("(prefers-reduced-motion: reduce)");

    const syncPlayback = () => {
      if (!instance) return;
      const shouldPlay =
        intersecting &&
        container.ownerDocument.visibilityState === "visible" &&
        !reducedMotion.matches;
      if (shouldPlay) instance.play();
      else instance.pause();
    };

    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!entry) return;
            intersecting = entry.isIntersecting;
            syncPlayback();
          })
        : null;
    observer?.observe(container);
    reducedMotion.addEventListener("change", syncPlayback);
    container.ownerDocument.addEventListener("visibilitychange", syncPlayback);

    const animationDataPromise =
      inlineData !== null
        ? Promise.resolve(sanitizeLottieAnimationData(inlineData))
        : fetchAndSanitizeLottieUrl(remoteUrl!, abortController.signal);

    void Promise.all([loadLottiePlayer(), animationDataPromise])
      .then(([lottie, animationData]) => {
        if (cancelled) return;
        if (!animationData) {
          setFailedData(data);
          return;
        }
        instance = lottie.loadAnimation({
          container,
          renderer: "svg",
          loop: true,
          autoplay: false,
          autoloadSegments: false,
          animationData,
        });
        instance.addEventListener?.("DOMLoaded", syncPlayback);
        syncPlayback();
      })
      .catch(() => {
        if (!cancelled) setFailedData(data);
      });

    return () => {
      cancelled = true;
      abortController.abort();
      observer?.disconnect();
      reducedMotion.removeEventListener("change", syncPlayback);
      container.ownerDocument.removeEventListener("visibilitychange", syncPlayback);
      instance?.removeEventListener?.("DOMLoaded", syncPlayback);
      instance?.destroy();
    };
  }, [data]);

  if (loadFailed) {
    return (
      <ImagePlusIcon
        aria-hidden="true"
        className={cn("size-full shrink-0 text-muted-foreground", className)}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={cn("shrink-0 overflow-hidden [&>svg]:size-full", className)}
    />
  );
}
