import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  DESKTOP_WALLPAPER_MAX_BYTES,
  DESKTOP_WALLPAPER_MAX_PIXELS,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { removeLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { useEnvironmentPresentation } from "~/state/presentation";
import { useEnvironmentScope } from "~/state/session";
import { readBoundedDocument } from "../files/readBoundedDocument";
import { Button } from "../ui/button";

const Thumbnail = Schema.NullOr(
  Schema.String.check(
    Schema.isMaxLength(64 * 1024),
    Schema.isPattern(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/),
  ),
);

const isThumbnail = Schema.is(Thumbnail);

async function thumbnail(source: Blob) {
  if (source.size > DESKTOP_WALLPAPER_MAX_BYTES) return null;
  const header = new Uint8Array(await source.slice(0, IMAGE_DIMENSIONS_HEADER_BYTES).arrayBuffer());
  const dimensions = readImageDimensions(header);
  let image = source;
  if (dimensions === null) {
    if (String.fromCharCode(...header.subarray(4, 8)) !== "ftyp") return null;
    // Many macOS wallpaper files are HEIC. The file viewer's worker bounds decoded pixels.
    const { decodeImagePreview } = await import("../files/decodeImagePreview");
    const url = URL.createObjectURL(source);
    try {
      image = await decodeImagePreview(url, true, AbortSignal.timeout(30_000));
    } finally {
      URL.revokeObjectURL(url);
    }
  } else if (dimensions.width * dimensions.height > DESKTOP_WALLPAPER_MAX_PIXELS) {
    return null;
  }
  const bitmap = await createImageBitmap(image);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext("2d");
    if (!context) return null;
    const scale = Math.max(canvas.width / bitmap.width, canvas.height / bitmap.height);
    const width = bitmap.width * scale;
    const height = bitmap.height * scale;
    context.imageSmoothingQuality = "high";
    context.drawImage(
      bitmap,
      (canvas.width - width) / 2,
      (canvas.height - height) / 2,
      width,
      height,
    );
    const data = canvas.toDataURL("image/jpeg", 0.78);
    return isThumbnail(data) ? data : null;
  } finally {
    bitmap.close();
  }
}

async function desktopImage(mint: () => Promise<string | null>) {
  const url = await mint();
  if (!url) return null;
  const bytes = await readBoundedDocument(
    url,
    AbortSignal.timeout(20_000),
    DESKTOP_WALLPAPER_MAX_BYTES,
    { cache: "no-store" },
  );
  return thumbnail(new Blob([bytes]));
}

function WallpaperControls({
  environmentId,
  hasWallpaper,
  onChange,
}: {
  environmentId: EnvironmentId;
  hasWallpaper: boolean;
  onChange: (value: string | null) => void;
}) {
  const gt = useGT();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canImport =
    presentation?.connection.phase === "connected" &&
    presentation.serverConfig?.desktopWallpaper === true &&
    canRead;
  const mint = useAssetUrlRefresh(environmentId, { _tag: "desktop-wallpaper" }, 8_000);
  const filePicker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = async (file?: File) => {
    setBusy(true);
    setError(null);
    const result = await settlePromise(() => (file ? thumbnail(file) : desktopImage(mint)));
    // A closed inspector must not restore a thumbnail after the environment was removed.
    if (!filePicker.current) return;
    setBusy(false);
    if (result._tag === "Success" && result.value !== null) {
      onChange(result.value);
    } else {
      setError(
        file
          ? gt`Choose a supported image up to 16 MB.`
          : gt`Desktop wallpaper unavailable. Choose an image instead.`,
      );
    }
  };
  return (
    <div className="flex flex-col gap-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        {canImport ? (
          <Button variant="outline" size="compact" disabled={busy} onClick={() => void load()}>
            <T>Use desktop wallpaper</T>
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="compact"
          disabled={busy}
          onClick={() => filePicker.current?.click()}
        >
          <T>Choose image</T>
        </Button>
        <input
          ref={filePicker}
          type="file"
          hidden
          accept="image/jpeg,image/png,image/webp,image/gif,.heic,.heif"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void load(file);
          }}
        />
        {hasWallpaper ? (
          <Button
            variant="ghost-muted"
            size="compact"
            disabled={busy}
            onClick={() => {
              setError(null);
              onChange(null);
            }}
          >
            <T>Remove image</T>
          </Button>
        ) : null}
      </div>
      <span role="status" className="text-muted-foreground">
        {busy ? gt`Loading image…` : (error ?? gt`The wallpaper thumbnail stays on this device.`)}
      </span>
    </div>
  );
}

const wallpaperKey = (id: EnvironmentId) => `t3code:environment-wallpaper:${id}`;

export function clearEnvironmentWallpaper(id: EnvironmentId) {
  try {
    removeLocalStorageItem(wallpaperKey(id));
  } catch {
    // A browser that blocks local storage must still let the user remove a host.
  }
}

export function useEnvironmentWallpaper(environmentId: EnvironmentId) {
  const [wallpaper, setWallpaper] = useLocalStorage(wallpaperKey(environmentId), null, Thumbnail);
  return {
    wallpaper,
    controls: (
      <WallpaperControls
        key={environmentId}
        environmentId={environmentId}
        hasWallpaper={wallpaper !== null}
        onChange={setWallpaper}
      />
    ),
  };
}
