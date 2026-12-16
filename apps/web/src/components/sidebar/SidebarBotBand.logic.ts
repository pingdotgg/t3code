import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";

export type BotCapsuleState = ThreadListStatus | "idle";

export interface BotCapsuleTone {
  readonly surfaceClass: string;
  readonly ringClass: string;
  readonly hoverRingClass: string;
  readonly hoverTintClass: string;
  readonly auraClass: string | null;
  readonly pingClass: string | null;
}

export function resolveBotCapsuleTone(input: {
  readonly state: BotCapsuleState;
  readonly dotClass?: string;
  readonly joined?: boolean;
}): BotCapsuleTone {
  switch (input.state) {
    case "idle":
      return input.joined
        ? {
            surfaceClass: "bg-card",
            ringClass: "ring-foreground/20",
            hoverRingClass: "group-hover/bot-band:ring-foreground/35",
            hoverTintClass: "bg-foreground/4",
            auraClass: null,
            pingClass: null,
          }
        : {
            surfaceClass: "bg-card/85 group-hover/bot-band:bg-card",
            ringClass: "ring-border/80",
            hoverRingClass: "group-hover/bot-band:ring-foreground/25",
            hoverTintClass: "bg-foreground/3",
            auraClass: null,
            pingClass: null,
          };
    case "working":
    case "preparing":
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-info/35",
        hoverRingClass: "group-hover/bot-band:ring-info/65",
        hoverTintClass: "bg-info/7",
        auraClass: "ring-info/55",
        pingClass: "bg-info/75",
      };
    case "approval":
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-warning/35",
        hoverRingClass: "group-hover/bot-band:ring-warning/65",
        hoverTintClass: "bg-warning/8",
        auraClass: "ring-warning/60",
        pingClass: "bg-warning/75",
      };
    case "input":
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-primary/35",
        hoverRingClass: "group-hover/bot-band:ring-primary/65",
        hoverTintClass: "bg-primary/8",
        auraClass: "ring-primary/60",
        pingClass: "bg-primary/75",
      };
    case "request":
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-guest/35",
        hoverRingClass: "group-hover/bot-band:ring-guest/65",
        hoverTintClass: "bg-guest/8",
        auraClass: "ring-guest/60",
        pingClass: "bg-guest/75",
      };
    case "failed":
    case "limited":
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-error/40",
        hoverRingClass: "group-hover/bot-band:ring-error/70",
        hoverTintClass: "bg-error/7",
        auraClass: null,
        pingClass: null,
      };
    case "ready":
      if (input.dotClass?.includes("emerald")) {
        return {
          surfaceClass: "bg-card",
          ringClass: "ring-success/40",
          hoverRingClass: "group-hover/bot-band:ring-success/70",
          hoverTintClass: "bg-success/7",
          auraClass: null,
          pingClass: null,
        };
      }
      if (input.dotClass?.includes("violet")) {
        return {
          surfaceClass: "bg-card",
          ringClass: "ring-primary/40",
          hoverRingClass: "group-hover/bot-band:ring-primary/70",
          hoverTintClass: "bg-primary/7",
          auraClass: null,
          pingClass: null,
        };
      }
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-border",
        hoverRingClass: "group-hover/bot-band:ring-foreground/25",
        hoverTintClass: "bg-foreground/4",
        auraClass: null,
        pingClass: null,
      };
    default:
      return {
        surfaceClass: "bg-card",
        ringClass: "ring-border",
        hoverRingClass: "group-hover/bot-band:ring-foreground/25",
        hoverTintClass: "bg-foreground/4",
        auraClass: null,
        pingClass: null,
      };
  }
}
