import type { EnvironmentId } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useMessages } from "gt-react";

import { useFileMetadata } from "../../hooks/useFileMetadata";
import { hasSpecificPierreIconForFileName } from "../../pierre-icons";
import { TooltipPath } from "../ui/tooltip";
import { PierreEntryIcon } from "./PierreEntryIcon";

export function WorkspaceEntryIcon(props: {
  path: string;
  environmentId?: EnvironmentId | null | undefined;
  cwd?: string | undefined;
  knownFile?: boolean | undefined;
  theme: "light" | "dark";
}) {
  const skipLookup = props.knownFile === true && hasSpecificPierreIconForFileName(props.path);
  const metadata = useFileMetadata(
    skipLookup ? null : props.environmentId,
    props.path,
    props.cwd,
    "icon",
  );
  return (
    <PierreEntryIcon
      pathValue={props.path}
      kind={metadata?.kind === "directory" ? "directory" : "file"}
      mimeType={metadata?.mimeType}
      theme={props.theme}
    />
  );
}

export function WorkspaceEntryTooltip(props: {
  path: string;
  label?: string;
  environmentId?: EnvironmentId | null | undefined;
  cwd?: string | undefined;
}) {
  const metadata = useFileMetadata(props.environmentId, props.path, props.cwd);
  const messages = useMessages();
  const locale = useFormattingLocale();
  return (
    <>
      <TooltipPath>{props.label ?? props.path}</TooltipPath>
      {metadata?.byteLength === undefined
        ? null
        : ` · ${formatAttachmentSize(metadata.byteLength, messages, locale)}`}
    </>
  );
}
