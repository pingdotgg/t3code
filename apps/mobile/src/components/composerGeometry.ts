/** The one-line row every composer control sits in; also the minimum touch target. */
export const COMPOSER_ROW_HEIGHT = 44;

/** Large controls (iPad, sidebar tab picker) pad the pill so its corner clears the send circle. */
export const LARGE_COMPOSER_PADDING = 4;
export const LARGE_COMPOSER_RADIUS = COMPOSER_ROW_HEIGHT / 2 + LARGE_COMPOSER_PADDING;

/** The large send circle sits 6pt inside the pill on every side, so the corners run concentric. */
export const LARGE_COMPOSER_ACTION_CIRCLE = 40;
export const LARGE_COMPOSER_ACTION_WIDTH = COMPOSER_ROW_HEIGHT + 2 * LARGE_COMPOSER_PADDING;
