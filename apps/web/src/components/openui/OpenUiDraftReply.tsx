import { createContext, use } from "react";

/**
 * Puts text in the composer as a draft and says whether it landed. It never sends: the user reads
 * and edits the draft, then sends it themselves. Unset where there is no composer to draft into,
 * which leaves a block's buttons and forms disabled.
 */
export type OpenUiDraftReply = (text: string) => boolean;

const OpenUiDraftReplyContext = createContext<OpenUiDraftReply | null>(null);

export const OpenUiDraftReplyProvider = OpenUiDraftReplyContext.Provider;

export const useOpenUiDraftReply = (): OpenUiDraftReply | null => use(OpenUiDraftReplyContext);
