// Apple's iOS 26 floating 48 pt bottom bar sits 28 pt from the sides and bottom screen edge
// (rounded-end centers at 52 pt, matching the 62 pt tab bar at 21 pt without lifting too high on
// larger-radius displays).
const IOS_CONCENTRIC_BAR_CORNER_CENTER = 52;
const IOS_CONCENTRIC_PHONE_BAR_MAX_INSET = 28;
const PHONE_COMPOSER_DEFAULT_PILL_RADIUS = 24;

export const DEFAULT_COMPOSER_SIDE_INSET = 12;

interface PhoneComposerInsetInput {
  readonly isIOS: boolean;
  readonly isPhone: boolean;
  readonly usesLargeControls: boolean;
  readonly bottomSafeArea: number;
  readonly leftSafeArea: number;
  readonly rightSafeArea: number;
}

function isConcentricRoundedPhoneLayout(input: PhoneComposerInsetInput): boolean {
  return (
    input.isIOS &&
    input.isPhone &&
    !input.usesLargeControls &&
    input.bottomSafeArea > 0 &&
    input.leftSafeArea === 0 &&
    input.rightSafeArea === 0
  );
}

export function concentricPhoneComposerInset(
  input: PhoneComposerInsetInput,
  pillRadius = PHONE_COMPOSER_DEFAULT_PILL_RADIUS,
): number | undefined {
  if (!isConcentricRoundedPhoneLayout(input)) return undefined;
  return Math.min(
    Math.max(IOS_CONCENTRIC_BAR_CORNER_CENTER - pillRadius, DEFAULT_COMPOSER_SIDE_INSET),
    IOS_CONCENTRIC_PHONE_BAR_MAX_INSET,
  );
}

export function restingPhoneComposerSideInset(
  input: PhoneComposerInsetInput,
  pillRadius = PHONE_COMPOSER_DEFAULT_PILL_RADIUS,
): number {
  return concentricPhoneComposerInset(input, pillRadius) ?? DEFAULT_COMPOSER_SIDE_INSET;
}
