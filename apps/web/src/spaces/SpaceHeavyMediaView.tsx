import { T, useGT } from "gt-react";
import { RegistryContext } from "@effect/atom-react";
import { lazy, Suspense, useEffect, useContext, useState, useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceAssetMetadata } from "@t2code/contracts/spaces";
import { SpaceHeavyMediaSource } from "@t2code/client-runtime/spaces";
import { useLongLivedAssetUrl } from "../assets/longLivedAssetUrls";
import { useAssetUrlRefresh } from "../assets/assetUrls";
import { Button } from "../components/ui/button";
import { MediaVideoPlayer } from "../components/media/MediaVideoPlayer";
import { spaceImagePreviews } from "./imageRuntime";

const PdfViewer = lazy(() => import("../components/files/PdfViewer"));
export function SpaceHeavyMediaView({
  environmentId,
  metadata,
  kind,
  current,
}: {
  environmentId: EnvironmentId;
  metadata: SpaceAssetMetadata;
  kind: "pdf" | "video";
  current: () => boolean;
}) {
  const gt = useGT();

  const registry = useContext(RegistryContext);
  const [admission] = useState(() => spaceImagePreviews(registry).watchHeavy());
  const lease = useSyncExternalStore(admission.subscribe, admission.getSnapshot);
  const [owner] = useState(
    () => new SpaceHeavyMediaSource(() => admission.getSnapshot().active && current()),
  );
  const source = useSyncExternalStore(owner.subscribe, owner.getSnapshot);
  const resource = { _tag: "spaces-asset" as const, environmentId, assetId: metadata.assetId };
  const enabled = lease.active && owner.current();
  const url = useLongLivedAssetUrl(enabled ? environmentId : null, resource);
  const refresh = useAssetUrlRefresh(enabled ? environmentId : null, enabled ? resource : null);
  const availableUrl = url._tag === "Success" ? url.url : null;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Adopt the authorized signed source before mounting its decoder; ref cleanup may clear the DOM src.
  useEffect(() => {
    if (source.active && source.url === null && availableUrl) owner.adoptUrl(availableUrl);
  }, [owner, source.active, source.url, availableUrl]);
  const src = source.url;
  const retry = () => owner.retry(refresh);
  return (
    <div className="space-y-2">
      {!lease.active ? (
        <>
          <p role="status">
            <T>One PDF or video can be open across all views.</T>
          </p>
          <Button variant="outline" onClick={admission.retry}>
            <T>Retry preview admission</T>
          </Button>
        </>
      ) : src && enabled ? (
        kind === "pdf" ? (
          <div className="flex h-[70vh] min-h-0 flex-col">
            <Suspense
              fallback={
                <p role="status">
                  <T>Loading PDF viewer…</T>
                </p>
              }
            >
              <PdfViewer
                key={JSON.stringify([src, source.attempt])}
                src={src}
                title={metadata.name}
                rangeBytes={metadata.byteSize}
                initialPage={owner.getPage}
                onPageChange={owner.rememberPage}
                onRetry={() => {
                  void retry().catch(() => {});
                }}
              />
            </Suspense>
          </div>
        ) : (
          <div
            onTimeUpdate={(event) => {
              if (event.target instanceof HTMLVideoElement)
                owner.remember(event.target, source.attempt);
            }}
            onPlay={(event) => {
              if (event.target instanceof HTMLVideoElement)
                owner.remember(event.target, source.attempt);
            }}
            onPause={(event) => {
              if (event.target instanceof HTMLVideoElement)
                owner.remember(event.target, source.attempt);
            }}
            onSeeked={(event) => {
              if (event.target instanceof HTMLVideoElement)
                owner.remember(event.target, source.attempt);
            }}
            onLoadedMetadata={(event) => {
              if (event.target instanceof HTMLVideoElement && src)
                owner.loaded(event.target, source.attempt, src);
            }}
          >
            <MediaVideoPlayer
              key={source.attempt}
              bindVideo={owner.bindVideo}
              src={src}
              label={metadata.name}
              revision={metadata.digest}
              preload="metadata"
              onRetry={retry}
            />
          </div>
        )
      ) : (
        <p role="status">
          {url._tag === "Failure" ? gt`Media URL unavailable` : gt`Loading media URL…`}
        </p>
      )}
      {source.error || lease.error ? (
        <p role="alert">{String(source.error ?? lease.error)}</p>
      ) : null}
      {lease.active ? (
        <Button
          variant="outline"
          disabled={!enabled || source.busy}
          onClick={() => {
            void retry().catch(() => {});
          }}
        >
          <T>Refresh URL / reopen at retained position</T>
        </Button>
      ) : null}
      {kind === "pdf" ? (
        <p>
          <T>
            Range preview, up to 2,000 pages. Reopen restores the last page; download remains
            available.
          </T>
        </p>
      ) : null}
    </div>
  );
}
