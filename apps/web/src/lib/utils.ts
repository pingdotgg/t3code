import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import { type CxOptions, cx } from "class-variance-authority";
import { mSource, msg } from "gt-react";
import { extendTailwindMerge } from "tailwind-merge";
import { DraftId } from "../composerDraftStore";
import { randomUUID } from "./randomUUID";
import type { MessageResolver } from "../i18n/messages";

// Register extra font sizes and background images so tailwind-merge does not
// treat text-2xs or bg-composer-seam-below as colors.
const twMerge = extendTailwindMerge({
  extend: {
    theme: { text: ["2xs", "3xs", "4xs", "5xs", "relay"] },
    classGroups: { "bg-image": [{ bg: ["composer-seam-below", "composer-seam-above"] }] },
  },
});

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}

export { isMacPlatform, normalizeSearchText };

export function isWindowsPlatform(platform: string): boolean {
  return /^win(dows)?/i.test(platform);
}

export function getLocalFileManagerName(
  platform: string,
  resolve: MessageResolver = mSource,
): string {
  if (isMacPlatform(platform)) {
    return "Finder";
  }
  if (isWindowsPlatform(platform)) {
    return resolve(msg({ context: "the Windows file manager app" })`File Explorer`);
  }
  return resolve(msg({ context: "the Linux file manager app" })`Files`);
}

export { randomUUID };

export const newProjectId = (): ProjectId => ProjectId.make(randomUUID());

export const newThreadId = (): ThreadId => ThreadId.make(randomUUID());

export const newDraftId = (): DraftId => DraftId.make(randomUUID());

export const newMessageId = (): MessageId => MessageId.make(randomUUID());
