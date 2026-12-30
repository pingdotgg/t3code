/**
 * Which composer takes composer shortcuts. An inspector can show a second thread's composer beside
 * the first, and the one mounted last would otherwise take keys meant for the one being typed in.
 */
export function createComposerKeyTarget() {
  let focused: object | null = null;
  return {
    setFocused(composer: object, isFocused: boolean) {
      if (isFocused) focused = composer;
      else if (focused === composer) focused = null;
    },
    /** False while another composer is being typed in. */
    accepts: (composer: object) => focused === null || focused === composer,
  };
}
