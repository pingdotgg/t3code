import {
  measureRestingComposerControls,
  readRestingComposerControlsSignature,
} from "./restingComposerControlsMeasurement";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import {
  resolveRestingComposerControlsLayout,
  type RestingComposerControlsMeasurement,
} from "../composerFooterLayout";
import { useLayoutEffect, useRef, useState } from "react";

const MAX_MEASUREMENT_CACHE_ENTRIES = 32;
let fontGeneration = 0;
let fontListenerAttached = false;
const measurementCache = new Map<string, RestingComposerControlsMeasurement>();

function ensureFontGenerationListener(): void {
  if (fontListenerAttached || typeof document === "undefined" || !document.fonts) return;
  fontListenerAttached = true;
  document.fonts.addEventListener("loadingdone", () => {
    fontGeneration += 1;
    measurementCache.clear();
  });
}

function readMeasurementCacheKey(
  controls: HTMLElement,
  useControlsAsHost: boolean,
  signature: string,
): string {
  const view = controls.ownerDocument.defaultView;
  const isNarrow = view !== null && view.innerWidth < 640 ? "1" : "0";
  return `${fontGeneration}\0${useControlsAsHost ? "1" : "0"}\0${isNarrow}\0${signature}`;
}

function getCachedMeasurement(key: string): RestingComposerControlsMeasurement | undefined {
  const cached = measurementCache.get(key);
  if (cached === undefined) return undefined;
  measurementCache.delete(key);
  measurementCache.set(key, cached);
  return cached;
}

function deleteCachedMeasurement(key: string): void {
  measurementCache.delete(key);
}

function setCachedMeasurement(key: string, measurement: RestingComposerControlsMeasurement): void {
  // Hidden / display:none controls report zero natural width; never cache that.
  if (measurement.naturalFixedWidth <= 0) return;
  measurementCache.delete(key);
  measurementCache.set(key, measurement);
  if (measurementCache.size > MAX_MEASUREMENT_CACHE_ENTRIES) {
    const oldest = measurementCache.keys().next().value;
    if (oldest !== undefined) measurementCache.delete(oldest);
  }
}

function collectObservedElements(currentHost: HTMLElement, controls: HTMLElement): Element[] {
  const elements: Element[] = [currentHost];
  if (controls !== currentHost) elements.push(controls);
  const descendants = controls.querySelectorAll<HTMLElement>(
    "[data-resting-block], [data-composer-control-label], [data-chat-provider-model-picker-label]",
  );
  for (let index = 0; index < descendants.length; index += 1) {
    elements.push(descendants[index]!);
  }
  return elements;
}

function sameElements(previous: readonly Element[], next: readonly Element[]): boolean {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

function readHostContentWidth(element: HTMLElement): number {
  const style = getComputedStyle(element);
  return (
    element.clientWidth -
    (Number.parseFloat(style.paddingInlineStart) || 0) -
    (Number.parseFloat(style.paddingInlineEnd) || 0)
  );
}

export function useRestingComposerControlsLayout(
  host: HTMLDivElement | null,
  useControlsAsHost = false,
) {
  const [controls, setControls] = useState<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const attachControls = useStableCallback((element: HTMLDivElement | null) => {
    controlsRef.current = element;
    setControls(element);
  });
  const [layout, setLayout] = useState<{
    hiddenCount: number;
    iconOnlyCount?: number;
    visible: boolean;
  }>({ hiddenCount: 0, visible: true });

  const applyMeasurement = useStableCallback(
    (measurement: RestingComposerControlsMeasurement, hostWidth: number) => {
      setLayout((current) => {
        const next = resolveRestingComposerControlsLayout({
          ...measurement,
          hostWidth,
          previous: current,
        });
        return next.hiddenCount === current.hiddenCount &&
          next.iconOnlyCount === current.iconOnlyCount &&
          next.visible === current.visible
          ? current
          : next;
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes control resize, DOM mutations and font loading to measure which controls fit
  useLayoutEffect(() => {
    const currentHost = useControlsAsHost ? controls : host;
    if (!currentHost || !controls) return;
    ensureFontGenerationListener();

    let stopObserving = () => {};
    let observedElements: Element[] = [];
    let lastSignature: string | null = null;
    let lastHostWidth: number | null = null;
    const observedChildWidths = new Map<Element, number>();

    const resolveAndApply = (options?: {
      readonly forceRemeasure?: boolean;
      readonly hostWidthOverride?: number;
    }) => {
      const signature = readRestingComposerControlsSignature(controls);
      if (signature === null) return;
      const cacheKey = readMeasurementCacheKey(controls, useControlsAsHost, signature);
      if (options?.forceRemeasure) {
        deleteCachedMeasurement(cacheKey);
      }
      let measurement = options?.forceRemeasure ? undefined : getCachedMeasurement(cacheKey);
      if (measurement === undefined) {
        measurement = measureRestingComposerControls(controls) ?? undefined;
        if (measurement === undefined) return;
        setCachedMeasurement(cacheKey, measurement);
      }
      const hostWidth =
        options?.hostWidthOverride ?? lastHostWidth ?? readHostContentWidth(currentHost);
      lastHostWidth = hostWidth;
      lastSignature = signature;
      applyMeasurement(measurement, hostWidth);
    };

    const onResize = (entries: readonly ResizeObserverEntry[]) => {
      let hostWidthChanged = false;
      let childWidthChanged = false;
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (entry.target === currentHost) {
          if (lastHostWidth === null || Math.abs(lastHostWidth - width) >= 0.5) {
            lastHostWidth = width;
            hostWidthChanged = true;
          }
          continue;
        }
        const previousWidth = observedChildWidths.get(entry.target);
        observedChildWidths.set(entry.target, width);
        if (previousWidth !== undefined && Math.abs(previousWidth - width) >= 0.5) {
          childWidthChanged = true;
        }
      }
      const signature = readRestingComposerControlsSignature(controls);
      if (signature === null) return;
      if (!hostWidthChanged && !childWidthChanged && signature === lastSignature) {
        return;
      }
      resolveAndApply({
        forceRemeasure: childWidthChanged,
        ...(lastHostWidth !== null ? { hostWidthOverride: lastHostWidth } : {}),
      });
    };

    const syncObservation = (fromMutation: boolean) => {
      const nextObserved = collectObservedElements(currentHost, controls);
      const nextSignature = readRestingComposerControlsSignature(controls);
      const elementsChanged = !sameElements(observedElements, nextObserved);
      if (fromMutation && !elementsChanged && nextSignature === lastSignature) {
        return;
      }
      if (elementsChanged) {
        observedElements = nextObserved;
        const retained = new Set(nextObserved);
        for (const element of observedChildWidths.keys()) {
          if (!retained.has(element)) observedChildWidths.delete(element);
        }
        stopObserving();
        stopObserving = observeResize(nextObserved, onResize, { flush: false });
      }
      if (typeof ResizeObserver === "undefined") {
        resolveAndApply({ forceRemeasure: fromMutation });
      } else if (
        fromMutation &&
        nextSignature !== null &&
        nextSignature !== lastSignature &&
        lastHostWidth !== null
      ) {
        resolveAndApply({ hostWidthOverride: lastHostWidth });
      }
    };

    syncObservation(false);
    const mutations = new MutationObserver(() => syncObservation(true));
    mutations.observe(controls, { childList: true, subtree: true, characterData: true });
    const onFontsLoaded = () => {
      resolveAndApply({ forceRemeasure: true });
    };
    document.fonts?.addEventListener("loadingdone", onFontsLoaded);
    return () => {
      stopObserving();
      mutations.disconnect();
      document.fonts?.removeEventListener("loadingdone", onFontsLoaded);
    };
  }, [host, controls, useControlsAsHost, applyMeasurement]);

  return {
    controlsRef,
    attachControls,
    hiddenBlockCount: layout.hiddenCount,
    iconOnlyBlockCount: layout.iconOnlyCount ?? 0,
    controlsVisible: layout.visible,
  };
}
