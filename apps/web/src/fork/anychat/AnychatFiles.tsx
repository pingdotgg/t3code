import { DownloadIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use, useEffect, useRef, useState } from "react";

import { PierreEntryIcon } from "../../components/chat/PierreEntryIcon";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { cn } from "../../lib/utils";
import { anychatThreadPath } from "./anychatApi";
import {
  type AnychatAccess,
  anychatAccess,
  anychatUrl,
  useAnychatAccess,
} from "./anychatConnection";
import type { AnychatFiles as Files } from "./anychatSource";

// `anychat-web` serves these inline; it sends every other file as a download.
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

const fileUrl = (files: Files, access: AnychatAccess, name: string) =>
  anychatUrl(
    access,
    anychatThreadPath(files.project, files.threadId, `/files/${encodeURIComponent(name)}`),
  );

// A connection without cookies carries a short-lived ticket; open and retry with a new one.
const freshUrl = async (files: Files, name: string) => {
  const access = await anychatAccess(files.environmentId, true);
  return access === null ? null : fileUrl(files, access, name);
};

function AnychatImage(props: {
  readonly files: Files;
  readonly access: AnychatAccess;
  readonly name: string;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  // Keep the initial URL stable across unrelated ticket refreshes; renew only if this image fails.
  const [src, setSrc] = useState(() => fileUrl(props.files, props.access, props.name));
  const renewed = useRef(false);
  return (
    <button
      type="button"
      className="relative block cursor-zoom-in overflow-hidden rounded-2xl after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-black/9 after:ring-inset dark:after:ring-white/12"
      aria-label={gt`Preview ${{ label: props.name }}`}
      onClick={props.onOpen}
    >
      <img
        src={src}
        alt={props.name}
        decoding="async"
        className="block h-48 w-auto min-w-24 max-w-full object-contain"
        onError={() => {
          if (props.access.credentials || renewed.current) return;
          renewed.current = true;
          void freshUrl(props.files, props.name).then((next) => {
            if (next !== null) setSrc(next);
          });
        }}
      />
    </button>
  );
}

/** Renders inline image previews with lightbox support and download links for files attached to an anychat message. */
export function AnychatFileList(props: { readonly files: Files; readonly fromUser: boolean }) {
  const { files } = props;
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const access = useAnychatAccess(files.environmentId);
  // A slow ticket must not open this message's images after it has left the screen.
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks whether the row is still on screen for the async image open
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (access === null) return null;
  const images = files.names.filter((name) => IMAGE_FILE.test(name));
  const openImage = async (index: number) => {
    const current = access.credentials ? access : await anychatAccess(files.environmentId, true);
    if (current === null || !mounted.current) return;
    ctx.onImageExpand({
      index,
      images: images.map((name) => ({
        name,
        src: fileUrl(files, current, name),
        ...(current.credentials ? {} : { renewSrc: () => freshUrl(files, name) }),
      })),
    });
  };
  return (
    <div className={cn("flex max-w-full flex-col gap-2", props.fromUser ? "items-end" : "mt-2")}>
      {files.names.map((name) =>
        IMAGE_FILE.test(name) ? (
          <AnychatImage
            key={`${files.environmentId}\u0000${files.project}\u0000${files.threadId}\u0000${name}`}
            files={files}
            access={access}
            name={name}
            onOpen={() => void openImage(images.indexOf(name))}
          />
        ) : (
          <a
            key={name}
            href={fileUrl(files, access, name)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={gt`Download ${{ label: name }}`}
            className="flex min-w-0 max-w-full items-center gap-2 rounded-md py-1 text-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset focus-visible:outline-none"
            onClick={(event) => {
              if (access.credentials) return;
              event.preventDefault();
              void freshUrl(files, name).then((url) => {
                if (url !== null) window.open(url, "_blank", "noopener,noreferrer");
              });
            }}
          >
            <PierreEntryIcon pathValue={name} kind="file" theme={ctx.resolvedTheme} />
            <span className="min-w-0 truncate">{name}</span>
            <DownloadIcon className="size-4 shrink-0 text-muted-foreground" />
          </a>
        ),
      )}
    </div>
  );
}
