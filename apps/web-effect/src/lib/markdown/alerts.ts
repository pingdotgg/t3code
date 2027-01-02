import { msg, type M } from "gt-i18n";
import {
  createElement,
  Info,
  Lightbulb,
  MessageSquareWarning,
  OctagonAlert,
  Star,
  TriangleAlert,
  type IconNode,
} from "lucide";

// apps/web's GITHUB_ALERT_PRESENTATIONS.
const ALERTS: Record<
  string,
  {
    readonly label: string;
    readonly icon: IconNode;
    readonly border: string;
    readonly title: string;
  }
> = {
  insight: { label: msg("Insight"), icon: Star, border: "border-info", title: "text-info" },
  note: {
    label: msg("Note"),
    icon: Info,
    border: "border-blue-500/70",
    title: "text-blue-600 dark:text-blue-400",
  },
  tip: {
    label: msg("Tip"),
    icon: Lightbulb,
    border: "border-emerald-500/70",
    title: "text-emerald-600 dark:text-emerald-400",
  },
  important: {
    label: msg("Important"),
    icon: MessageSquareWarning,
    border: "border-purple-500/70",
    title: "text-purple-600 dark:text-purple-400",
  },
  warning: {
    label: msg("Warning"),
    icon: TriangleAlert,
    border: "border-amber-500/70",
    title: "text-amber-600 dark:text-amber-500",
  },
  caution: {
    label: msg("Caution"),
    icon: OctagonAlert,
    border: "border-red-500/70",
    title: "text-red-600 dark:text-red-400",
  },
};

/** apps/web's MarkdownBlockquote: a quote `data-alert` marks draws as a labelled callout. */
export function drawAlerts(root: ParentNode, resolve: M) {
  for (const quote of root.querySelectorAll("blockquote[data-alert]")) {
    const kind = quote.getAttribute("data-alert") ?? "";
    const alert = ALERTS[kind];
    if (alert === undefined) {
      quote.removeAttribute("data-alert");
      continue;
    }
    const callout = document.createElement("div");
    callout.setAttribute("role", "note");
    callout.dataset.markdownAlert = kind;
    const dir = quote.getAttribute("dir");
    if (dir !== null) callout.dir = dir;
    callout.className = `my-1 border-s-2 ps-3 ${alert.border}`;
    const label = document.createElement("p");
    label.dataset.threadFindIgnore = "true";
    label.dataset.markdownAlertLabel = "";
    label.className = `flex items-center gap-1.5 font-medium ${alert.title}`;
    const icon = createElement(alert.icon, { "aria-hidden": "true", class: "size-3.5 shrink-0" });
    label.append(icon, resolve(alert.label));
    callout.append(label, ...quote.childNodes);
    quote.replaceWith(callout);
  }
}
