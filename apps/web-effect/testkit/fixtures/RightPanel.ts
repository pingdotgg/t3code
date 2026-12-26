// apps/web's right-panel store (`t3code:right-panel-state:v2`) as local storage holds it, for a
// story that opens on panels a reload restores.

export const RIGHT_PANEL_STORE_KEY = "t3code:right-panel-state:v2";

/** Each thread's panel by its scoped key (`<environmentId>:<threadId>`), in apps/web's surfaces. */
export const savedRightPanels = (
  byThreadKey: Readonly<
    Record<
      string,
      {
        readonly surfaces: ReadonlyArray<Readonly<Record<string, unknown>>>;
        readonly activeSurfaceId: string | null;
        readonly isOpen?: boolean;
      }
    >
  >,
): Record<string, string> => ({
  [RIGHT_PANEL_STORE_KEY]: JSON.stringify({
    state: {
      byThreadKey: Object.fromEntries(
        Object.entries(byThreadKey).map(([key, panel]) => [key, { isOpen: false, ...panel }]),
      ),
      threadPanelVisibilityByThreadKey: {},
    },
    version: 17,
  }),
});
