import { type WorkingAnimationCustomSource } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-react";

export interface WorkingAnimationExamplePreset {
  readonly id: string;
  readonly label: string | Msg;
  readonly source: WorkingAnimationCustomSource;
}

// Original MIT-licensed 24x24 pixel-art GIFs so users can try custom GIFs offline in one click.
export const WORKING_ANIMATION_EXAMPLE_GIFS: ReadonlyArray<WorkingAnimationExamplePreset> = [
  {
    id: "typing-chibi",
    label: msg({ context: "example working animation gif" })`Typing Chibi`,
    source: {
      kind: "image",
      label: "typing-chibi.gif",
      data: "data:image/gif;base64,R0lGODlhGAAYALMAAAAAAB4gMGNm8YGM+P/gxv+RpP////u/JDi9+EdVaQAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCwAAACwAAAAAGAAYAAAEdhDISau9OOcQMNdAIHSXSFaHFBRc667nlB6iYN/4HUupOOTAwW5iChCOyCNn5BklnwSTBFExKQ1XJZNadbKM0VWUCeASnUhOUuqpAW2fzTs3PI/mtToopKfELUd7gXttL4YtJQkJCIoIjIuPj3WHlH2El5iZGREAIfkECQsAAAAsAAAAABgAGAAABHMQyEmrvTjrPQ8OwRcCnlcFwmiho3kWYCwHcIYKeK7n6ikMu+CgR2EFCMgkEpT6pJRQAquCACBYS0N22aQCsLCjlCbtrp5JkHIqCupAmpubZ4vNb0QKUsTR7OMzgTIXAQkJCIYIiIeLi3lfgpF9k5SVlgARACH5BAkLAAAALAAAAAAYABgAAAR2EMhJq7045xAw10AgdJdIVocUFFzrrueUHqJg3/gdS6k45MDBbmIKEI7II2fkGSWfBJMEUTEpDVclk1p1sozRVZQJ4BKdSE5S6qkBbZ/NOzc8j+a1Oiikp8QtR3uBe20vhi0lCQkIigiMi4+PdYeUfYSXmJkZEQAh+QQJCwAAACwAAAAAGAAYAAAEchDISau9OOs9Dw7BFwKeVwXCaKGjeRZgLAdwhgp4rufqKQy74KBHYQUIyCQSlPqklFACq4IAIFjLo1Q7pQKwhWi4u3omQUry6hbEgTTsttsWk9+IFKSIo9HDZ4AyFwEJCQiFCIeGiop4X4GQfJKTlJUAEQA7",
    },
  },
  {
    id: "bongo-cat",
    label: msg({ context: "example working animation gif" })`Bongo Cat`,
    source: {
      kind: "image",
      label: "bongo-cat.gif",
      data: "data:image/gif;base64,R0lGODlhGAAYAKIAAAAAAB8jMP///+vu9v+etdl3V/u/JAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCwAAACwAAAAAGAAYAAADWgi63P4wyjlDkDYGIe7bHbQRYTOWDshZrIoyLifPsgfTOG0vqoX7qxSHVHMRd4pYZ/UT5masF+9ZC34G1KVUYaBIuiyvyCoGtM7odLLAbrvfb096ri7b73hHAgAh+QQJCwAAACwAAAAAGAAYAAADWwi63P4wykmrDOFmGITYTvdxAjE2nQminoe9ovvEbW2fDH3fqxJjvF/IY2oBW8UeAGZ08UIi3U65dO6MnMG1NjBYUBiF9+uTgWHoNNpXaLvfcPhGTVeT7/j8IgEAIfkECQsAAAAsAAAAABgAGAAAA1oIutz+MMo5Q5A2BiHu2x20EWEzlg7IWayKMi4nz7IH0zhtL6qF+6sUh1RzEXeKWGf1E+ZmrBfvWQt+BtSlVGGgSLosr8gqBrTO6HSywG67329Peq4u2+94RwIAIfkECQsAAAAsAAAAABgAGAAAA1sIutz+MMpJqwzhZhiE2E73cQIxNp0Jop6HvaL7xG1tnwx936sSY7xfyGNqAVvFHgBmdPFCIt1OuXTujJzBtTYwWFAYhffrk4Fh6DTaV2i733D4Rk1Xk+/4/CIBADs=",
    },
  },
  {
    id: "hyper-duck",
    label: msg({ context: "example working animation gif" })`Hyper Duck`,
    source: {
      kind: "image",
      label: "hyper-duck.gif",
      data: "data:image/gif;base64,R0lGODlhGAAYAKIAAAAAAC0iFv3gR/rMFflzFv///zi9+AAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAAGAAYAAADTgi63P4wyklXuLeyK3rPVeCNX/iRQkCJQsGSanQRxAtLAV2jJc6NmNgKNhiAcChMD2IrFm9Mj9MJRPI8QpkNm50EMZqwhLYgi8/otDqcAAAh+QQJCgAAACwAAAAAGAAYAAADUAi63P4wShVqna6KvS8GASd2iiGFAioGgOFCaKGuLRwQxJxaJ56PKNZJA/RgdLQJEngSDZ4DJowDhSanI+kwu/tQLDyveEwG4MyEsnrNbj8SACH5BAkKAAAALAAAAAAYABgAAANRCLrc/jDKSVe4t7Ires+KIQVe+QFGGpECWwbh2hXuOwYEUdtrrpse2G2HEVKIgwFoBMScZJ5k0mR0uKRSHmTXPHJb1UkRoylLcgu0ec1uu8sJACH5BAkKAAAALAAAAAAYABgAAANMCLrc/jDKSasNGNuFhfdaFXwkKIKlEFCjULTlGmEEAYOZFNR2bOqdWIiV+sh0RdLxcRs4B7HZ5/lUIpM/YHHIyuQ2NUB4Qy6bz2hAAgA7",
    },
  },
];
