import { createThreadDialog } from "./threadOverlayRetention";

export const shareSnapshotDialog = createThreadDialog("share-snapshot:dialog-thread");
export const openShareSnapshotDialog = shareSnapshotDialog.open;
