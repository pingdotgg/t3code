/**
 * apps/web's shell.openExternal in a browser: false when the browser blocked the pop-up.
 * `noopener` makes open() return null even on success, so a blank tab detects a blocked pop-up,
 * then a `noreferrer` link navigates it, keeping this origin private.
 */
export const openInNewTab = (url: string): boolean => {
  const opened = window.open("", "_blank");
  if (opened === null) return false;
  opened.opener = null;
  const link = opened.document.createElement("a");
  link.href = url;
  link.rel = "noreferrer";
  opened.document.body.append(link);
  link.click();
  return true;
};
