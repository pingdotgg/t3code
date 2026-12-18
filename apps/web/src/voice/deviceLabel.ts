// oxlint-disable t3code/no-untranslated-copy -- Device labels stay English: the agent reads them in its tool result.
/** "<device> (<surface>)": what the agent reads when it says where a line was spoken. */
export function describeWebDevice(input: {
  readonly userAgent: string;
  readonly isDesktopApp: boolean;
}): string {
  const { userAgent } = input;
  if (input.isDesktopApp) {
    if (/Windows/i.test(userAgent)) return "Windows PC (desktop)";
    if (/Linux|X11/i.test(userAgent) && !/Android/i.test(userAgent)) return "Linux PC (desktop)";
    return "Mac (desktop)";
  }
  // Order matters: Edge and Opera say Chrome, Chrome says Safari.
  if (/Edg\//.test(userAgent)) return "Edge (web)";
  if (/OPR\/|Opera/.test(userAgent)) return "Opera (web)";
  if (/Firefox\/|FxiOS\//.test(userAgent)) return "Firefox (web)";
  if (/Chrome\/|CriOS\//.test(userAgent)) return "Chrome (web)";
  if (/Safari\//.test(userAgent)) return "Safari (web)";
  return "Browser (web)";
}
