let navigate: ((href: string) => void) | null = null;

/** The app's link handler, so the dictation pill can return to its chat from any screen. */
export function installVoiceDestinationLinks(link: (href: string) => void): () => void {
  navigate = link;
  return () => {
    if (navigate === link) navigate = null;
  };
}

export function openVoiceDestination(href: string): void {
  navigate?.(href);
}
