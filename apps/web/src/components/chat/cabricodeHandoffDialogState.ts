import { createThreadDialog } from "./threadOverlayRetention";

export const teammateHandoffDialog = createThreadDialog("teammate-handoff:dialog-thread");
export const openTeammateHandoffDialog = teammateHandoffDialog.open;
