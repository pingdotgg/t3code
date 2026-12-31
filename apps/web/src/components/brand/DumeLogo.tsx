import {
  BRAND_YOLK,
  CAP_PATH,
  D_WITH_EYE_PATH,
  LOGO_CAP_TRANSFORM,
  LOGO_E_PATH,
  LOGO_M_PATH,
  LOGO_U_PATH,
} from "./brandPaths";

/** The full logo: letters in the text color, accents in the brand yellow. */
export function DumeLogo({ className }: { readonly className?: string }) {
  return (
    <svg
      role="img"
      aria-label="Dum-E"
      className={className}
      viewBox="-6 -14 546 200"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path fillRule="evenodd" d={D_WITH_EYE_PATH} />
      <path d={LOGO_U_PATH} />
      <path d={LOGO_M_PATH} />
      <path d={LOGO_E_PATH} />
      <g fill={BRAND_YOLK}>
        <path transform={LOGO_CAP_TRANSFORM} d={CAP_PATH} />
        <rect x="366" y="108" width="50" height="24" rx="12" />
        <circle cx="522" cy="72" r="12" />
        <circle cx="522" cy="120" r="12" />
        <circle cx="522" cy="168" r="12" />
      </g>
    </svg>
  );
}
