import type { Plugin } from "vite-plus";

// Insert before the closing brace of index.html's BUILT_IN_THEME_PALETTES literal.
const ANCHOR = "\n        };\n        const BUILT_IN_THEME_MODES = ";

/** Boot splash colors for the Tandem themes. src/tandem/tandemThemes.test.ts keeps them in sync. */
const TANDEM_BOOT_PALETTES = `
          signal: {
            light: {
              background: "oklch(0.977095 0.011511 37.422)",
              foreground: "oklch(0.201435 0.034913 32.269)",
              accent: "oklch(0.646321 0.240916 32.615)",
              chrome: "oklch(0.977095 0.011511 37.422)",
            },
            dark: {
              background: "oklch(0.144788 0 0)",
              foreground: "oklch(0.950319 0.025066 32.863)",
              accent: "oklch(0.646321 0.240916 32.615)",
              chrome: "oklch(0.144788 0 0)",
            },
          },
          volt: {
            light: {
              background: "oklch(0.978657 0.01117 141.264)",
              foreground: "oklch(0.201107 0.03496 138.222)",
              accent: "oklch(0.801026 0.247276 137.952)",
              chrome: "oklch(0.978657 0.01117 141.264)",
            },
            dark: {
              background: "oklch(0.144788 0 0)",
              foreground: "oklch(0.949482 0.033781 127.223)",
              accent: "oklch(0.919912 0.222744 128.271)",
              chrome: "oklch(0.144788 0 0)",
            },
          },
          ion: {
            light: {
              background: "oklch(0.977429 0.007902 216.624)",
              foreground: "oklch(0.200497 0.027822 220.941)",
              accent: "oklch(0.608911 0.110939 221.723)",
              chrome: "oklch(0.977429 0.007902 216.624)",
            },
            dark: {
              background: "oklch(0.144788 0 0)",
              foreground: "oklch(0.949976 0.033618 212.846)",
              accent: "oklch(0.797116 0.133888 211.53)",
              chrome: "oklch(0.144788 0 0)",
            },
          },
          nova: {
            light: {
              background: "oklch(0.971698 0.014904 338.91)",
              foreground: "oklch(0.199425 0.035638 343.411)",
              accent: "oklch(0.596541 0.234397 344.667)",
              chrome: "oklch(0.971698 0.014904 338.91)",
            },
            dark: {
              background: "oklch(0.147335 0.010732 285.007)",
              foreground: "oklch(0.949395 0.033465 341.016)",
              accent: "oklch(0.695426 0.259171 342.292)",
              chrome: "oklch(0.147335 0.010732 285.007)",
            },
          },
          slate: {
            light: {
              background: "oklch(0.972191 0.003423 247.858)",
              foreground: "oklch(0.200789 0.013579 243.633)",
              accent: "oklch(0.459591 0.052897 246.207)",
              chrome: "oklch(0.972191 0.003423 247.858)",
            },
            dark: {
              background: "oklch(0.240663 0.016096 252.442)",
              foreground: "oklch(0.950395 0.013481 240.956)",
              accent: "oklch(0.748909 0.053203 238.722)",
              chrome: "oklch(0.240663 0.016096 252.442)",
            },
          },
          copper: {
            light: {
              background: "oklch(0.967915 0.014738 70.89)",
              foreground: "oklch(0.199913 0.032116 56.654)",
              accent: "oklch(0.587177 0.130286 56.773)",
              chrome: "oklch(0.967915 0.014738 70.89)",
            },
            dark: {
              background: "oklch(0.228103 0.01954 52.41)",
              foreground: "oklch(0.949398 0.032226 61.43)",
              accent: "oklch(0.731187 0.127843 63.316)",
              chrome: "oklch(0.228103 0.01954 52.41)",
            },
          },
          borealis: {
            light: {
              background: "oklch(0.974783 0.014238 169.252)",
              foreground: "oklch(0.200641 0.035587 158.483)",
              accent: "oklch(0.772965 0.176753 158.682)",
              chrome: "oklch(0.974783 0.014238 169.252)",
            },
            dark: {
              background: "oklch(0.199277 0.028256 170.557)",
              foreground: "oklch(0.948991 0.034682 164.148)",
              accent: "oklch(0.822626 0.167695 163.376)",
              chrome: "oklch(0.199277 0.028256 170.557)",
            },
          },
          sakura: {
            light: {
              background: "oklch(0.968335 0.017406 355.102)",
              foreground: "oklch(0.199673 0.034556 353.963)",
              accent: "oklch(0.709629 0.209193 354.954)",
              chrome: "oklch(0.968335 0.017406 355.102)",
            },
            dark: {
              background: "oklch(0.152833 0.010597 341.75)",
              foreground: "oklch(0.950404 0.029754 348.19)",
              accent: "oklch(0.759888 0.173124 349.158)",
              chrome: "oklch(0.152833 0.010597 341.75)",
            },
          },
          gilded: {
            light: {
              background: "oklch(0.973502 0.013888 88.683)",
              foreground: "oklch(0.200318 0.027449 83.834)",
              accent: "oklch(0.629028 0.109523 82.849)",
              chrome: "oklch(0.973502 0.013888 88.683)",
            },
            dark: {
              background: "oklch(0.149548 0.006722 92.351)",
              foreground: "oklch(0.949563 0.03025 90.329)",
              accent: "oklch(0.834592 0.121828 89.584)",
              chrome: "oklch(0.149548 0.006722 92.351)",
            },
          },
          tangerine: {
            light: {
              background: "oklch(0.972507 0.01983 69.999)",
              foreground: "oklch(0.200809 0.035478 49.541)",
              accent: "oklch(0.723635 0.186755 48.898)",
              chrome: "oklch(0.972507 0.01983 69.999)",
            },
            dark: {
              background: "oklch(0.189917 0.020109 66.111)",
              foreground: "oklch(0.9499 0.030463 57.916)",
              accent: "oklch(0.776078 0.158539 59.042)",
              chrome: "oklch(0.189917 0.020109 66.111)",
            },
          },
          mint: {
            light: {
              background: "oklch(0.97506 0.01368 174.173)",
              foreground: "oklch(0.200348 0.034251 167.758)",
              accent: "oklch(0.738987 0.151559 166.941)",
              chrome: "oklch(0.97506 0.01368 174.173)",
            },
            dark: {
              background: "oklch(0.183916 0.017232 175.283)",
              foreground: "oklch(0.950905 0.035725 167.64)",
              accent: "oklch(0.834401 0.152513 169.23)",
              chrome: "oklch(0.183916 0.017232 175.283)",
            },
          },
          ignite: {
            light: {
              background: "oklch(0.974088 0.014331 50.808)",
              foreground: "oklch(0.199198 0.034309 38.276)",
              accent: "oklch(0.633176 0.199578 39.616)",
              chrome: "oklch(0.974088 0.014331 50.808)",
            },
            dark: {
              background: "oklch(0.144788 0 0)",
              foreground: "oklch(0.949789 0.025925 38.464)",
              accent: "oklch(0.633176 0.199578 39.616)",
              chrome: "oklch(0.144788 0 0)",
            },
          },
          circuit: {
            light: {
              background: "oklch(0.963048 0.019297 302.21)",
              foreground: "oklch(0.200661 0.033785 293.949)",
              accent: "oklch(0.539602 0.245498 293.808)",
              chrome: "oklch(0.963048 0.019297 302.21)",
            },
            dark: {
              background: "oklch(0.144788 0 0)",
              foreground: "oklch(0.950998 0.025565 293.16)",
              accent: "oklch(0.539602 0.245498 293.808)",
              chrome: "oklch(0.144788 0 0)",
            },
          },
          pulse: {
            light: {
              background: "oklch(0.998415 0.004069 121.558)",
              foreground: "oklch(0.199349 0.036123 298.418)",
              accent: "oklch(0.508368 0.260397 299.672)",
              chrome: "oklch(0.998415 0.004069 121.558)",
            },
            dark: {
              background: "oklch(0.144788 0 0)",
              foreground: "oklch(0.950614 0.027388 299.553)",
              accent: "oklch(0.508368 0.260397 299.672)",
              chrome: "oklch(0.144788 0 0)",
            },
          },
          noir: {
            light: {
              background: "oklch(0.991069 0 0)",
              foreground: "oklch(0.273936 0.005477 286.033)",
              accent: "oklch(0.633176 0.199578 39.616)",
              chrome: "oklch(0.991069 0 0)",
            },
            dark: {
              background: "oklch(0 0 0)",
              foreground: "oklch(0.970151 0 0)",
              accent: "oklch(0.682353 0.210764 37.698)",
              chrome: "oklch(0.144788 0 0)",
            },
          },`;

export function injectTandemBootPalettes(html: string): string {
  // The build also runs this on other HTML entries (e.g. the EPUB preview), which have no boot script.
  if (!html.includes("BUILT_IN_THEME_PALETTES")) return html;
  const index = html.indexOf(ANCHOR);
  if (index === -1 || html.indexOf(ANCHOR, index + 1) !== -1) {
    throw new Error(
      "index.html no longer has one BUILT_IN_THEME_PALETTES anchor for Tandem themes",
    );
  }
  return `${html.slice(0, index)}${TANDEM_BOOT_PALETTES}${html.slice(index)}`;
}

/** Adds the Tandem palettes to index.html's boot script, so the upstream file stays untouched. */
export function tandemBootPalettesPlugin(): Plugin {
  return {
    name: "tandem:boot-palettes",
    transformIndexHtml: injectTandemBootPalettes,
  };
}
