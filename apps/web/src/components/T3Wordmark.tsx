import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="18 24 92 84" xmlns="http://www.w3.org/2000/svg">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M36 24H92C101.941 24 110 32.059 110 42V74C110 83.941 101.941 92 92 92H53L30 107C28 108.3 25.5 106.7 26 104.3L30.5 91.5C23.2 89.2 18 82.2 18 74V42C18 32.059 26.059 24 36 24ZM36 74V44H46V48.5C48.4 45.2 52 43.2 56.5 43.2C61.2 43.2 64.7 45.3 66.8 49C69.4 45.2 73.4 43.2 78.3 43.2C86.2 43.2 92 48.6 92 57.2V74H82V58.4C82 54.1 79.4 51.6 75.5 51.6C71.5 51.6 69 54.3 69 58.6V74H59V58.4C59 54.1 56.4 51.6 52.5 51.6C48.5 51.6 46 54.3 46 58.6V74H36Z"
        fill="currentColor"
      />
    </svg>
  );
}
