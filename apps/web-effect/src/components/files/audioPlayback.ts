import { audioMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";

/**
 * apps/web's browserCanPlayAudio. Chromium has no AIFF demuxer, so a known audio extension does
 * not make a file playable. A declared alias the browser does not recognize (`audio/wave`) falls
 * back to the extension.
 */
export function browserCanPlayAudio(file: { readonly name: string; readonly mimeType?: string }) {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  const audio = document.createElement("audio");
  if (mime?.startsWith("audio/") && audio.canPlayType(mime) !== "") return true;
  const type = audioMimeTypeFromExtension(file.name.slice(file.name.lastIndexOf(".")));
  return type === null ? !mime?.startsWith("audio/") : audio.canPlayType(type) !== "";
}
