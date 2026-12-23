import { createThreadDialog } from "./threadOverlayRetention";

export const guestShareDialog = createThreadDialog("guest-share:dialog-thread");
export const openGuestShareDialog = guestShareDialog.open;
