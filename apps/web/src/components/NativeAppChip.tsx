import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AppContextRecord } from "@t3tools/contracts/composerContext";
import type { CuaApplication } from "@t3tools/contracts/cua";
import { useGT } from "gt-react";
import { AppWindowIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import { ContextChip, ContextChipLabel } from "./ContextChip";

export function NativeAppIcon({
  app,
  environmentId,
  fallback,
  className,
}: {
  app: CuaApplication;
  environmentId: string;
  fallback?: ReactNode;
  className?: string;
}) {
  const reference =
    app.bundleId && /^[A-Za-z0-9._-]+(?:![A-Za-z0-9._-]+)?$/u.test(app.bundleId)
      ? { _tag: "app-id" as const, appId: app.bundleId }
      : { _tag: "display-name" as const, displayName: app.name };
  const icon = useAssetUrlState(EnvironmentId.make(environmentId), {
    _tag: "native-app-icon",
    app: reference,
  });
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = icon._tag === "Success" ? icon.url : null;
  const loaded = url !== null && loadedUrl === url && failedUrl !== url;
  return (
    <span
      aria-hidden="true"
      className={cn("relative inline-flex size-4 shrink-0 items-center justify-center", className)}
    >
      {!loaded ? (fallback ?? <AppWindowIcon className="size-full" />) : null}
      {url !== null && failedUrl !== url ? (
        <img
          src={url}
          alt=""
          hidden={!loaded}
          className="absolute inset-0 size-full object-contain"
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
        />
      ) : null}
    </span>
  );
}

/** Inline chip for a mentioned desktop app, in the composer and in sent messages. */
export function NativeAppChip(props: {
  record: Pick<AppContextRecord, "environmentId" | "name" | "bundleId" | "launchPath">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const { record } = props;
  const app = {
    name: record.name,
    ...(record.bundleId !== undefined ? { bundleId: record.bundleId } : {}),
    ...(record.launchPath !== undefined ? { launchPath: record.launchPath } : {}),
  };
  return (
    <ContextChip
      kind="mention"
      title={gt`Application: ${{ name: record.name }}`}
      data-markdown-copy={props.copyMarkdown}
    >
      <NativeAppIcon app={app} environmentId={record.environmentId} />
      <ContextChipLabel>{record.name}</ContextChipLabel>
    </ContextChip>
  );
}
