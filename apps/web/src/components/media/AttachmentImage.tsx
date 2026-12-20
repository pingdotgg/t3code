import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type SyntheticEvent,
} from "react";
import { isHeicImageFile } from "../../lib/imageCompression";

const TRANSIENT_RETRY_DELAYS_MS = [800, 2_500, 5_000] as const;

type AttachmentImageProps = ComponentProps<"img"> & {
  name: string;
  mimeType?: string | undefined;
  allowLargeFile?: boolean;
  onDecodeError?: (cause: unknown) => void;
  /** Re-mints a fresh signed asset URL after a transient network or tunnel failure. */
  onRefreshSrc?: (() => Promise<string | null>) | undefined;
};

// Keep import expressions outside hooks until React Compiler supports them.
const loadImageDecoder = () => import("../files/decodeImagePreview");

function isRetryableNetworkImageSrc(src: string | undefined): src is string {
  return typeof src === "string" && (src.startsWith("http://") || src.startsWith("https://"));
}

function appendRetryParam(src: string, attempt: number): string {
  try {
    const url = new URL(src);
    url.searchParams.set("_t3r", String(attempt));
    return url.toString();
  } catch {
    return src;
  }
}

export function AttachmentImage({
  name,
  mimeType,
  allowLargeFile = false,
  onDecodeError,
  onRefreshSrc,
  ...props
}: AttachmentImageProps) {
  const fallback =
    isHeicImageFile({ name, type: mimeType ?? "" }) ||
    /\.tiff?$/i.test(name) ||
    /^image\/tiff$/i.test(mimeType ?? "");
  return fallback ? (
    <DecodedImage
      key={JSON.stringify([props.src, allowLargeFile])}
      {...props}
      name={name}
      mimeType={mimeType}
      allowLargeFile={allowLargeFile}
      {...(onDecodeError ? { onDecodeError } : {})}
    />
  ) : (
    <RetryingImage {...props} onRefreshSrc={onRefreshSrc} />
  );
}

type RetryImageState = {
  /** Latest parent `src` prop observed by this retry cycle. */
  readonly propSrc: string | undefined;
  /** Current `src` rendered on the underlying `<img>`. */
  readonly displaySrc: string | undefined;
  /** URL most recently returned by `onRefreshSrc`, so a matching parent update keeps `attempt`. */
  readonly refreshedSrc: string | null;
  /** True while an `onRefreshSrc` call is in flight and may trigger a parent `src` update. */
  readonly refreshing: boolean;
  readonly attempt: number;
  readonly failed: boolean;
};

function initialRetryState(src: string | undefined): RetryImageState {
  return {
    propSrc: src,
    displaySrc: src,
    refreshedSrc: null,
    refreshing: false,
    attempt: 0,
    failed: false,
  };
}

function RetryingImage({
  src,
  onError,
  onLoad,
  onRefreshSrc,
  ...props
}: ComponentProps<"img"> & {
  readonly onRefreshSrc?: (() => Promise<string | null>) | undefined;
}) {
  const [state, setState] = useState<RetryImageState>(() => initialRetryState(src));
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  if (src !== state.propSrc) {
    if (src !== undefined && src === state.refreshedSrc) {
      setState({ ...state, propSrc: src });
    } else if (state.refreshing) {
      setState({
        propSrc: src,
        displaySrc: src,
        refreshedSrc: src ?? null,
        refreshing: false,
        attempt: state.attempt + 1,
        failed: false,
      });
    } else {
      setState(initialRetryState(src));
    }
  }

  const runRetry = (
    baseSrc: string,
    currentDisplaySrc: string | undefined,
    nextAttempt: number,
  ) => {
    setState((current) => ({ ...current, refreshing: true }));
    const refresh = onRefreshSrc;
    void Promise.resolve(refresh ? refresh().catch(() => null) : null).then((refreshedUrl) => {
      if (!mountedRef.current) return;
      const freshUrl =
        refreshedUrl && isRetryableNetworkImageSrc(refreshedUrl) ? refreshedUrl : null;
      setState((current) => {
        if (!current.refreshing || current.propSrc !== baseSrc) return current;
        const base = freshUrl ?? baseSrc;
        return {
          propSrc: current.propSrc,
          displaySrc: base !== currentDisplaySrc ? base : appendRetryParam(base, nextAttempt),
          refreshedSrc: freshUrl,
          refreshing: false,
          attempt: nextAttempt,
          failed: false,
        };
      });
    });
  };

  const retryOnOnline = useEffectEvent(() => {
    if (!state.failed || !isRetryableNetworkImageSrc(src)) return;
    runRetry(src, state.displaySrc, state.attempt + 1);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending retry timers on unmount and retries failed loads when browser connectivity returns
  useEffect(() => {
    if (!isRetryableNetworkImageSrc(src)) return;
    mountedRef.current = true;
    const handleOnline = () => retryOnOnline();
    window.addEventListener("online", handleOnline);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("online", handleOnline);
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [src]);

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (state.failed || state.refreshing) {
      setState((current) => ({ ...current, failed: false, refreshing: false }));
    }
    onLoad?.(event);
  };

  const handleError = (event: SyntheticEvent<HTMLImageElement>) => {
    const delayMs = TRANSIENT_RETRY_DELAYS_MS[state.attempt];
    if (delayMs === undefined || !isRetryableNetworkImageSrc(src)) {
      setState((current) =>
        current.failed && !current.refreshing
          ? current
          : { ...current, failed: true, refreshing: false },
      );
      onError?.(event);
      return;
    }
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
    }
    const nextAttempt = state.attempt + 1;
    const currentDisplaySrc = state.displaySrc;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      runRetry(src, currentDisplaySrc, nextAttempt);
    }, delayMs);
  };

  return <img {...props} src={state.displaySrc} onLoad={handleLoad} onError={handleError} />;
}

type DecodeAttempt = { readonly controller: AbortController; objectUrl?: string };

function DecodedImage({
  name,
  mimeType,
  src,
  onError,
  allowLargeFile,
  onDecodeError,
  ...props
}: AttachmentImageProps) {
  const [previewUrl, setPreviewUrl] = useState<string>();
  // One decode per mount; the parent keys this component by src.
  const decodeRef = useRef<DecodeAttempt | null>(null);

  // The browser cannot show HEIC or TIFF itself, so its load error starts the decode.
  const decode = (event: SyntheticEvent<HTMLImageElement>) => {
    if (decodeRef.current !== null || !src) return onError?.(event);
    const attempt: DecodeAttempt = { controller: new AbortController() };
    decodeRef.current = attempt;
    const { signal } = attempt.controller;
    void loadImageDecoder()
      .then(async ({ decodeImagePreview }) => {
        if (signal.aborted) return;
        const blob = await decodeImagePreview(
          src,
          /\.hei[cf]$/i.test(name) || /^image\/hei[cf]$/i.test(mimeType ?? ""),
          signal,
          allowLargeFile,
        );
        if (signal.aborted) return;
        attempt.objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(attempt.objectUrl);
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        if (onDecodeError) onDecodeError(cause);
        else onError?.(event);
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the async decode and its blob URL live as long as this component
  useEffect(
    () => () => {
      const attempt = decodeRef.current;
      if (attempt === null) return;
      attempt.controller.abort();
      if (attempt.objectUrl) URL.revokeObjectURL(attempt.objectUrl);
    },
    [],
  );

  return <img {...props} src={previewUrl ?? src} onError={decode} />;
}
