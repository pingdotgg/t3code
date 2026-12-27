/** Where an invitation opens: the web app, or this origin when the build does not name one. */
export const inviteLink = (invitePath: string, webUrl = import.meta.env.VITE_CABRICODE_WEB_URL) =>
  `${(webUrl || window.location.origin).replace(/\/+$/u, "")}${invitePath}`;
