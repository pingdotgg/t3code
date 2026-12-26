import { createElement, type ComponentType, type SVGProps } from "react";

export type SocialDockAppId =
  | "tiktok"
  | "instagram"
  | "x"
  | "youtubeShorts"
  | "facebook";

export type SocialDockSettingKey =
  | "sideDockTikTokEnabled"
  | "sideDockInstagramEnabled"
  | "sideDockXEnabled"
  | "sideDockYouTubeShortsEnabled"
  | "sideDockFacebookEnabled";

export type SocialDockIconProps = SVGProps<SVGSVGElement>;

export function TikTokIcon(props: SocialDockIconProps) {
  return createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "currentColor",
      "aria-hidden": true,
      ...props,
    },
    createElement("path", {
      d: "M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.34 0 .66.06.96.16V9.01a6.34 6.34 0 0 0-.96-.08A6.33 6.33 0 0 0 3 15.26 6.33 6.33 0 0 0 9.33 21.6a6.33 6.33 0 0 0 6.34-6.34V8.81a8.2 8.2 0 0 0 4.79 1.54V6.9a4.85 4.85 0 0 1-.87-.21Z",
    }),
  );
}

export function InstagramIcon(props: SocialDockIconProps) {
  return createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
      ...props,
    },
    createElement("rect", { width: 20, height: 20, x: 2, y: 2, rx: 5, ry: 5 }),
    createElement("circle", { cx: 12, cy: 12, r: 4 }),
    createElement("circle", { cx: 17.5, cy: 6.5, r: 1, fill: "currentColor", stroke: "none" }),
  );
}

export function XIcon(props: SocialDockIconProps) {
  return createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "currentColor",
      "aria-hidden": true,
      ...props,
    },
    createElement("path", {
      d: "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z",
    }),
  );
}

export function YouTubeShortsIcon(props: SocialDockIconProps) {
  return createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "currentColor",
      "aria-hidden": true,
      ...props,
    },
    createElement("path", {
      d: "M17.77 10.32c-.77-.32-1.2-.5-1.2-.5L18 9.06c1.84-.96 2.53-3.23 1.56-5.06s-3.24-2.53-5.07-1.56L6 6.94c-1.29.68-2.07 2.04-2 3.49.07 1.42.93 2.67 2.22 3.25.03.01 1.2.5 1.2.5L6 14.93c-1.83.97-2.53 3.24-1.56 5.07.97 1.83 3.24 2.53 5.07 1.56l8.5-4.5c1.29-.68 2.06-2.04 1.99-3.49-.07-1.42-.94-2.68-2.23-3.25zM10 14.65v-5.3L15 12l-5 2.65z",
    }),
  );
}

export function FacebookIcon(props: SocialDockIconProps) {
  return createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "currentColor",
      "aria-hidden": true,
      ...props,
    },
    createElement("path", {
      d: "M22 12c0-5.523-4.477-10-10-10S2 6.477 2 12c0 4.991 3.657 9.128 8.438 9.878v-6.987h-2.54V12h2.54V9.797c0-2.506 1.492-3.89 3.777-3.89 1.094 0 2.238.195 2.238.195v2.46h-1.26c-1.243 0-1.63.771-1.63 1.562V12h2.773l-.443 2.89h-2.33v6.988C18.343 21.128 22 16.991 22 12z",
    }),
  );
}

export interface SocialDockApp {
  readonly id: SocialDockAppId;
  readonly label: string;
  readonly url: string;
  readonly settingKey: SocialDockSettingKey;
  readonly Icon: ComponentType<SocialDockIconProps>;
}

export const SOCIAL_DOCK_APPS: readonly SocialDockApp[] = [
  {
    id: "tiktok",
    label: "TikTok",
    url: "https://www.tiktok.com/",
    settingKey: "sideDockTikTokEnabled",
    Icon: TikTokIcon,
  },
  {
    id: "instagram",
    label: "Instagram",
    url: "https://www.instagram.com/",
    settingKey: "sideDockInstagramEnabled",
    Icon: InstagramIcon,
  },
  {
    id: "x",
    label: "X",
    url: "https://x.com/home",
    settingKey: "sideDockXEnabled",
    Icon: XIcon,
  },
  {
    id: "youtubeShorts",
    label: "YouTube Shorts",
    url: "https://m.youtube.com/shorts",
    settingKey: "sideDockYouTubeShortsEnabled",
    Icon: YouTubeShortsIcon,
  },
  {
    id: "facebook",
    label: "Facebook",
    url: "https://m.facebook.com/",
    settingKey: "sideDockFacebookEnabled",
    Icon: FacebookIcon,
  },
];
