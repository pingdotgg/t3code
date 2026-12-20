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
    <RetryingImage key={props.src ?? ""} {...props} onRefreshSrc={onRefreshSrc} />
  );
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
  const [state, setState] = useState<{
    readonly src: string | undefined;
    readonly attempt: number;
    readonly failed: boolean;
  }>({ src, attempt: 0, failed: false });
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const retryOnOnline = useEffectEvent(() => {
    if (!state.failed || !isRetryableNetworkImageSrc(src)) return;
    const nextAttempt = state.attempt + 1;
    const currentSrc = state.src;
    void Promise.resolve(onRefreshSrc ? onRefreshSrc().catch(() => null) : null).then(
      (refreshedUrl) => {
        if (!mountedRef.current) return;
        const base = refreshedUrl && isRetryableNetworkImageSrc(refreshedUrl) ? refreshedUrl : src;
        setState({
          src: base !== currentSrc ? base : appendRetryParam(base, nextAttempt),
          attempt: nextAttempt,
          failed: false,
        });
      },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending retry timers on unmount and retries failed loads when browser connectivity returns
  useEffect(() => {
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
  }, []);

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (state.failed) {
      setState((current) => ({ ...current, failed: false }));
    }
    onLoad?.(event);
  };

  const handleError = (event: SyntheticEvent<HTMLImageElement>) => {
    const delayMs = TRANSIENT_RETRY_DELAYS_MS[state.attempt];
    if (delayMs === undefined || !isRetryableNetworkImageSrc(src)) {
      setState((current) => (current.failed ? current : { ...current, failed: true }));
      onError?.(event);
      return;
    }
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
    }
    const nextAttempt = state.attempt + 1;
    const currentSrc = state.src;
    const refresh = onRefreshSrc;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void Promise.resolve(refresh ? refresh().catch(() => null) : null).then((refreshedUrl) => {
        if (!mountedRef.current) return;
        const base = refreshedUrl && isRetryableNetworkImageSrc(refreshedUrl) ? refreshedUrl : src;
        setState({
          src: base !== currentSrc ? base : appendRetryParam(base, nextAttempt),
          attempt: nextAttempt,
          failed: false,
        });
      });
    }, delayMs);
  };

  return <img {...props} src={state.src} onLoad={handleLoad} onError={handleError} />;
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
