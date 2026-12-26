import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import {
  providerInstanceGlyphs,
  providerInstanceInitials,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type * as Html from "effect/ui/html/Html";

import antigravityLogo from "./antigravity.png";

// Brand marks copied from apps/web's Icons.tsx (OpenAI, ClaudeAI, AntigravityIcon, ACPRegistryIcon), drawn the way
// its ProviderInstanceIcon does: a driver's package icon first, then these, then initials.
const OPENAI = {
  viewBox: "100 100 411 411",
  d: "M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z",
};
const CLAUDE = {
  viewBox: "0 0 256 257",
  d: "m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z",
};
const ACP_REGISTRY = {
  viewBox: "0 0 576 220",
  d: "M568.003 115.821L517.278 27.9661C507.183 10.4816 489.084 0.0227367 468.894 0.0227367C448.727 0.0227367 430.674 10.4361 420.556 27.8752L343.251 161.749H242.755C236.23 161.749 230.386 158.384 227.135 152.745C223.861 147.106 223.861 140.376 227.135 134.715L277.861 46.8603C281.112 41.2216 286.955 37.8338 293.481 37.8338C300.006 37.8338 305.827 41.1988 309.101 46.8603L312.125 52.0897C313.353 54.2042 315.604 55.5002 318.036 55.5002C320.469 55.5002 322.743 54.1815 323.948 52.067L337.385 28.5118C338.795 26.0335 338.522 22.9413 336.703 20.7586C325.699 7.57131 309.874 0 293.322 0C292.662 0 292.003 0 291.321 0.0454733C272.04 0.75031 254.76 11.1864 245.074 27.9434L200.215 105.657L155.81 29.1484C145.465 11.2092 126.594 0.0227367 106.608 0.0227367C105.949 0.0227367 105.289 0.0227367 104.607 0.06821C85.3265 0.773047 68.0467 11.2092 58.3608 27.9661L7.65806 115.821C-6.25678 139.899 -0.868187 168.82 21.05 187.759C29.8945 195.422 41.6039 199.628 54.0181 199.628H148.648C151.081 199.628 153.332 198.332 154.56 196.217L168.52 172.026C169.748 169.911 169.748 167.319 168.52 165.205C167.292 163.09 165.041 161.794 162.608 161.794H56.0417C49.5163 161.794 43.6729 158.429 40.4216 152.79C37.1475 147.152 37.1475 140.422 40.4216 134.76L91.1471 46.9057C94.3985 41.2671 100.242 37.8793 106.767 37.8793C113.293 37.8793 119.113 41.2443 122.387 46.9057L194.826 172.526C195.031 172.89 195.258 173.208 195.531 173.526C198.76 178.665 202.83 183.485 207.786 187.782C216.631 195.444 228.34 199.651 240.754 199.651H321.424L315.581 209.769C314.353 211.883 314.353 214.475 315.581 216.59C316.809 218.704 319.059 220 321.492 220H349.436C351.868 220 354.119 218.704 355.347 216.59L364.396 200.901L367.17 196.468C367.17 196.468 367.261 196.331 367.284 196.263L453.274 46.9285C456.525 41.2898 462.369 37.902 468.894 37.902C475.42 37.902 481.263 41.2671 484.514 46.9285L535.24 134.783C538.491 140.422 538.514 147.174 535.24 152.813C531.988 158.452 526.145 161.84 519.62 161.84H418.669C416.236 161.84 413.985 163.136 412.757 165.25L398.774 189.442C397.546 191.556 397.546 194.148 398.774 196.263C400.002 198.377 402.253 199.673 404.686 199.673H518.21C539.81 199.673 559.295 188.237 569.026 169.843C578.053 152.79 577.666 132.623 567.981 115.843L568.003 115.821Z",
};

// apps/web's AnthropicIcon and OpenRouterIcon (Simple Icons, CC0), for text generators.
const ANTHROPIC = {
  viewBox: "0 0 24 24",
  d: "M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z",
};
const OPENROUTER = {
  viewBox: "0 0 24 24",
  d: "M16.778 1.844v1.919q-.569-.026-1.138-.032-.708-.008-1.415.037c-1.93.126-4.023.728-6.149 2.237-2.911 2.066-2.731 1.95-4.14 2.75-.396.223-1.342.574-2.185.798-.841.225-1.753.333-1.751.333v4.229s.768.108 1.61.333c.842.224 1.789.575 2.185.799 1.41.798 1.228.683 4.14 2.75 2.126 1.509 4.22 2.11 6.148 2.236.88.058 1.716.041 2.555.005v1.918l7.222-4.168-7.222-4.17v2.176c-.86.038-1.611.065-2.278.021-1.364-.09-2.417-.357-3.979-1.465-2.244-1.593-2.866-2.027-3.68-2.508.889-.518 1.449-.906 3.822-2.59 1.56-1.109 2.614-1.377 3.978-1.466.667-.044 1.418-.017 2.278.02v2.176L24 6.014Z",
};

const BRAND: Record<
  string,
  {
    readonly mark: { viewBox: string; d: string };
    readonly className: string;
    readonly evenOdd?: boolean;
  }
> = {
  codex: { mark: OPENAI, className: "fill-current text-foreground", evenOdd: true },
  openai: { mark: OPENAI, className: "fill-current text-foreground", evenOdd: true },
  claudeAgent: { mark: CLAUDE, className: "fill-[#d97757]" },
  acpRegistry: { mark: ACP_REGISTRY, className: "fill-black dark:fill-white" },
  anthropic: { mark: ANTHROPIC, className: "fill-black dark:fill-white" },
  openrouter: { mark: OPENROUTER, className: "fill-black dark:fill-white" },
};

// apps/web's tile keeps one letter and drops the protocol mark below about 18px.
const CUSTOM_ENDPOINT_FULL_PX = 18;

/** The provider's mark at `size` px, as apps/web's ProviderInstanceIcon draws it. */
export const ProviderIcon = <M>(
  h: Html.H<M>,
  options: { readonly driver: string; readonly displayName: string; readonly size: number },
) => {
  const box = h.span
    .attr("aria-hidden", "true")
    .attr("data-provider-icon", options.driver)
    .class("relative isolate inline-flex shrink-0 items-center justify-center overflow-visible")
    .attr("style", `width:${options.size}px;height:${options.size}px`);
  // A custom OpenAI-compatible endpoint has no brand: its name, marked with the protocol.
  if (options.driver === "openaiCompatible") {
    const [first, ...rest] = providerInstanceGlyphs(providerInstanceInitials(options.displayName));
    const full = options.size >= CUSTOM_ENDPOINT_FULL_PX;
    return box.children(
      h.span
        .class(
          "relative flex size-full shrink-0 items-center justify-center rounded-md border bg-card text-4xs font-semibold leading-none text-foreground",
        )
        .children(
          first ?? "",
          full && rest.join(""),
          full &&
            h.span
              .class(
                "pointer-events-none absolute right-[-0.3125rem] bottom-[-0.3125rem] z-10 flex size-3 items-center justify-center rounded-full border border-card bg-card text-foreground shadow-sm",
              )
              .children(
                h
                  .el("svg")
                  .attrs({ viewBox: OPENAI.viewBox, width: "8", height: "8" })
                  .attr("class", "fill-current")
                  .children(
                    h.el("path").attrs({
                      d: OPENAI.d,
                      "fill-rule": "evenodd",
                      "clip-rule": "evenodd",
                    }),
                  ),
              ),
        ),
    );
  }
  const packageIcon = getProviderClient(options.driver)?.icon;
  if (packageIcon) {
    return box.children(
      h
        .el("svg")
        .attrs({ viewBox: packageIcon.viewBox, fill: "none", width: "100%", height: "100%" })
        .attr("class", "fill-(--icon-light) dark:fill-(--icon-dark)")
        .attr(
          "style",
          `--icon-light:${packageIcon.fill.light};--icon-dark:${packageIcon.fill.dark}`,
        )
        .children(
          packageIcon.paths.map((path, index) =>
            h
              .el("path")
              .key(String(index))
              .attrs({
                d: path.d,
                ...(path.fillRule ? { "fill-rule": path.fillRule } : {}),
                ...(path.fill
                  ? { style: `fill:light-dark(${path.fill.light},${path.fill.dark})` }
                  : {}),
              }),
          ),
        ),
    );
  }
  if (options.driver === "antigravity") {
    // apps/web's AntigravityIcon is a bitmap.
    return box.children(
      h.img.attr("src", antigravityLogo).attr("alt", "").class("size-full object-contain"),
    );
  }
  const brand = BRAND[options.driver];
  if (brand) {
    return box.children(
      h
        .el("svg")
        .attrs({
          viewBox: brand.mark.viewBox,
          width: "100%",
          height: "100%",
          preserveAspectRatio: "xMidYMid",
        })
        .attr("class", brand.className)
        .children(
          h.el("path").attrs({
            d: brand.mark.d,
            ...(brand.evenOdd ? { "fill-rule": "evenodd", "clip-rule": "evenodd" } : {}),
          }),
        ),
    );
  }
  return box.children(
    h.span
      .class("text-[9px] font-semibold leading-none text-muted-foreground")
      .children(providerInstanceInitials(options.displayName)),
  );
};

const BRAND_COLORS: Readonly<Record<string, string>> = {
  claudeAgent: "#d97757",
  antigravity: "#5b87bf",
};

/**
 * apps/web's providerLogoColor: the logo's own color, or null for marks that swap between
 * black and white per theme.
 */
export function providerLogoColor(driver: string): string | null {
  const fill = getProviderClient(driver)?.icon?.fill;
  if (fill) return fill.light === fill.dark ? fill.light : null;
  return BRAND_COLORS[driver] ?? null;
}
