import type * as Html from "effect/ui/html/Html";

import { Icons } from "../Icons.ts";

// Lucide icons the settings shell needs that Icons.ts does not have, drawn the same way (a CSS mask).
function maskIcon<Msg>(h: Html.H<Msg>, markup: string, size: number) {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${markup}</svg>`;
  const maskUrl = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  return h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      [
        `width:${size}px`,
        `height:${size}px`,
        "background-color:currentColor",
        `mask-image:${maskUrl}`,
        `-webkit-mask-image:${maskUrl}`,
        "mask-repeat:no-repeat",
        "-webkit-mask-repeat:no-repeat",
        "mask-size:contain",
        "-webkit-mask-size:contain",
        "mask-position:center",
        "-webkit-mask-position:center",
      ].join(";"),
    )
    .class("inline-block shrink-0");
}

const MARKUP = {
  plug: "<path d='M12 22v-5'/><path d='M9 8V2'/><path d='M15 8V2'/><path d='M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z'/>",
  pause:
    "<rect x='14' y='3' width='5' height='18' rx='1'/><rect x='5' y='3' width='5' height='18' rx='1'/>",
  settings2:
    "<path d='M20 7h-9'/><path d='M14 17H5'/><circle cx='17' cy='17' r='3'/><circle cx='7' cy='7' r='3'/>",
  wrench:
    "<path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'/>",
  mic: "<path d='M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z'/><path d='M19 10v2a7 7 0 0 1-14 0v-2'/><line x1='12' x2='12' y1='19' y2='22'/>",
  micOff:
    "<line x1='2' x2='22' y1='2' y2='22'/><path d='M18.89 13.23A7.12 7.12 0 0 0 19 12v-2'/><path d='M5 10v2a7 7 0 0 0 12 5'/><path d='M15 9.34V5a3 3 0 0 0-5.68-1.33'/><path d='M9 9v3a3 3 0 0 0 5.12 2.12'/><line x1='12' x2='12' y1='19' y2='22'/>",
  messageSquareText:
    // oxlint-disable-next-line t3code/no-untranslated-copy -- SVG path data
    "<path d='M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'/><path d='M13 8H7'/><path d='M17 12H7'/>",
  fileDiff:
    "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M9 10h6'/><path d='M12 13V7'/><path d='M9 17h6'/>",
  panelsTopLeft:
    "<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M3 9h18'/><path d='M9 21V9'/>",
  snapShot:
    "<path d='M8 3H6a3 3 0 0 0-3 3v2M16 3h2a3 3 0 0 1 3 3v2M21 16v2a3 3 0 0 1-3 3h-2M8 21H6a3 3 0 0 1-3-3v-2'/><rect width='10' height='8' x='7' y='8' rx='2'/><circle cx='12' cy='12' r='1.5'/>",
  bot: "<path d='M12 8V4H8'/><rect width='16' height='12' x='4' y='8' rx='2'/><path d='M2 14h2'/><path d='M20 14h2'/><path d='M15 13v2'/><path d='M9 13v2'/>",
  messagesSquare:
    "<path d='M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z'/><path d='M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1'/>",
  globe:
    "<circle cx='12' cy='12' r='10'/><path d='M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'/><path d='M2 12h20'/>",
  smartphone: "<rect width='14' height='20' x='5' y='2' rx='2' ry='2'/><path d='M12 18h.01'/>",
  calendarClock:
    "<path d='M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5'/><path d='M16 2v4'/><path d='M8 2v4'/><path d='M3 10h5'/><path d='M17.5 17.5 16 16.3V14'/><circle cx='16' cy='16' r='6'/>",
  folderTree:
    "<path d='M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z'/><path d='M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z'/><path d='M3 5a2 2 0 0 0 2 2h3'/><path d='M3 3v13a2 2 0 0 0 2 2h3'/>",
  server:
    "<rect width='20' height='8' x='2' y='2' rx='2' ry='2'/><rect width='20' height='8' x='2' y='14' rx='2' ry='2'/><line x1='6' x2='6.01' y1='6' y2='6'/><line x1='6' x2='6.01' y1='18' y2='18'/>",
  shieldCheck:
    "<path d='M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z'/><path d='m9 12 2 2 4-4'/>",
  keyRound:
    "<path d='M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z'/><circle cx='16.5' cy='7.5' r='.5' fill='black'/>",
  flaskConical:
    "<path d='M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2'/><path d='M6.453 15h11.094'/><path d='M8.5 2h7'/>",
  undo2:
    "<path d='M9 14 4 9l5-5'/><path d='M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11'/>",
  ellipsis:
    "<circle cx='12' cy='12' r='1'/><circle cx='19' cy='12' r='1'/><circle cx='5' cy='12' r='1'/>",
  fileJson:
    "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M14 2v4a2 2 0 0 0 2 2h4'/><path d='M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1'/><path d='M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1'/>",
  triangleAlert:
    "<path d='m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3'/><path d='M12 9v4'/><path d='M12 17h.01'/>",
  monitor:
    "<rect width='20' height='14' x='2' y='3' rx='2'/><line x1='8' x2='16' y1='21' y2='21'/><line x1='12' x2='12' y1='17' y2='21'/>",
  copy: "<rect width='14' height='14' x='8' y='8' rx='2' ry='2'/><path d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/>",
  paintbrush:
    "<path d='m14.622 17.897-10.68-2.913'/><path d='M18.376 2.622a1 1 0 1 1 3.002 3.002L17.36 9.643a.5.5 0 0 0 0 .707l.944.944a2.41 2.41 0 0 1 0 3.408l-.944.944a.5.5 0 0 1-.707 0L8.354 7.348a.5.5 0 0 1 0-.707l.944-.944a2.41 2.41 0 0 1 3.408 0l.944.944a.5.5 0 0 0 .707 0z'/><path d='M9 8c-1.804 2.71-3.97 3.46-6.583 3.948a.507.507 0 0 0-.302.819l7.32 8.883a1 1 0 0 0 1.185.204C12.735 20.405 16 16.792 16 15'/>",
} as const;

export type CoreIconName = keyof typeof MARKUP;

export function CoreIcon<Msg>(h: Html.H<Msg>, name: CoreIconName, size = 14) {
  return maskIcon(h, MARKUP[name], size);
}

/** The sidebar icon of each settings section, as SettingsSidebarNav draws them. */
export function SettingsSectionIcon<Msg>(h: Html.H<Msg>, section: string, size = 16) {
  switch (section) {
    case "general":
      return CoreIcon(h, "settings2", size);
    case "diagnostics":
    case "maintenance":
      return CoreIcon(h, "wrench", size);
    case "voice":
      return CoreIcon(h, "mic", size);
    case "appearance":
      return Icons.palette(h, size);
    case "chat":
      return CoreIcon(h, "messageSquareText", size);
    case "diffs":
      return CoreIcon(h, "fileDiff", size);
    case "projects":
      return CoreIcon(h, "panelsTopLeft", size);
    case "keybindings":
      return Icons.keyboard(h, size);
    case "snap-shot":
      return CoreIcon(h, "snapShot", size);
    case "providers":
      return CoreIcon(h, "bot", size);
    case "tools":
      return CoreIcon(h, "plug", size);
    case "threads":
      return CoreIcon(h, "messagesSquare", size);
    case "browser":
      return CoreIcon(h, "globe", size);
    case "devices":
      return CoreIcon(h, "smartphone", size);
    case "scheduled-tasks":
      return CoreIcon(h, "calendarClock", size);
    case "source-control":
      return Icons.gitBranch(h, size);
    case "worktrees":
      return CoreIcon(h, "folderTree", size);
    case "connections":
      return CoreIcon(h, "server", size);
    case "access":
      return CoreIcon(h, "shieldCheck", size);
    case "secrets":
      return CoreIcon(h, "keyRound", size);
    case "labs":
      return CoreIcon(h, "flaskConical", size);
    case "about":
      return Icons.info(h, size);
    case "archived":
      return Icons.archive(h, size);
    default:
      return CoreIcon(h, "settings2", size);
  }
}
