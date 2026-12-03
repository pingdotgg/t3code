import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import {
  CoreFormMessage,
  makeCoreSettingsForm,
  toggleFold,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { WELCOME_SECTION } from "./sections.ts";
import { AboutHostedRows } from "./AboutHostedRows.ts";
import { expectsPrimaryEnvironment } from "../../cloud/hostedApp.ts";
import { hostedAppChannel } from "../../lib/hostedApp.ts";
import { AboutVersionTitle } from "./AboutVersionTitle.ts";
import { DesktopCliCommandRow } from "./DesktopCliCommandRow.ts";
import { DesktopUpdateSettingsRows } from "../desktop/updates/DesktopUpdateSettingsRows.ts";
import { isElectron } from "../../lib/desktop.ts";
import { Button, LinkButton, Popover, QrCode, Settings } from "../../ui/index.ts";

/** Not a settings page: the shell leaves settings for the /welcome route. */

// Port of AboutSettingsPanel in apps/web/src/components/settings/SettingsPanels.tsx. The desktop
// app swaps the version row for its updater's rows and adds the `t3` command row.

const PRIVACY_POLICY_URL = "https://t3.codes/privacy-policy";

/** apps/web's APP_VERSION: this client's build, which can differ from a remote server's. */
const APP_VERSION: string = import.meta.env.APP_VERSION || "0.0.0";

// apps/web/src/components/Icons.tsx AppleIcon and AndroidIcon.
const APPLE_PATHS: ReadonlyArray<Record<string, string>> = [
  {
    d: "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701",
  },
];
const ANDROID_PATHS: ReadonlyArray<Record<string, string>> = [
  {
    d: "m8 3-1-2m9 2 1-2",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.4",
    "stroke-linecap": "round",
  },
  {
    "fill-rule": "evenodd",
    d: "M5 10a7 7 0 0 1 14 0H5Zm4-4a.8.8 0 1 0 0 1.6A.8.8 0 0 0 9 6Zm6 0a.8.8 0 1 0 0 1.6A.8.8 0 0 0 15 6Z",
  },
  {
    d: "M5 11h14v7a2 2 0 0 1-2 2v2a1.5 1.5 0 0 1-3 0v-2h-4v2a1.5 1.5 0 0 1-3 0v-2a2 2 0 0 1-2-2v-7Z",
  },
];
const ANDROID_RECTS: ReadonlyArray<Record<string, string>> = [
  { x: "1", y: "11", width: "3", height: "8", rx: "1.5" },
  { x: "20", y: "11", width: "3", height: "8", rx: "1.5" },
];

const MOBILE_STORES = [
  {
    label: msg("iPhone and iPad"),
    store: "App Store",
    url: "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824",
    paths: APPLE_PATHS,
    rects: [],
  },
  {
    label: "Android",
    store: "Google Play",
    url: "https://play.google.com/store/apps/details?id=com.t3tools.t3code",
    paths: ANDROID_PATHS,
    rects: ANDROID_RECTS,
  },
];

const StoreIcon = (h: CoreFormH, store: (typeof MOBILE_STORES)[number]) =>
  h
    .el("svg")
    .attrs({ viewBox: "0 0 24 24", fill: "currentColor" })
    .attr("aria-hidden", "true")
    .children(
      store.paths.map((attrs) => h.el("path").attrs(attrs)),
      store.rects.map((attrs) => h.el("rect").attrs(attrs)),
    );

/** apps/web's MobileAppSettingsRow: each store button opens a QR code for its link. */
function StoreButton(
  h: CoreFormH,
  m: Messages,
  store: (typeof MOBILE_STORES)[number],
  model: CoreFormContext["model"],
) {
  const id = `mobile-store-${store.store}`;
  const open = model.open[id] === true;
  return Popover.Root(h, {
    key: id,
    props: { open, side: "bottom", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => (open ? undefined : toggleFold(id)),
      onClose: () => (open ? toggleFold(id) : undefined),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        Button(h, {
          size: "sm",
          variant: "outline",
          element: popover.trigger({ element: h.button }),
        }).children(StoreIcon(h, store), m(store.label)),
        Popover.Content(h, popover, {
          popupClass: "w-max",
          children: [
            h.div.class("flex flex-col items-center gap-3").children(
              Popover.Title(h, popover).children(store.store),
              h.p
                .class("text-xs text-muted-foreground")
                .children(m(msg("Scan with your phone camera."))),
              h.div.class("rounded-lg bg-white p-1.5").children(
                QrCode(h, {
                  value: store.url,
                  size: 128,
                  level: "M",
                  marginSize: 1,
                  title: m(msg`${{ store: store.store }} link`),
                }),
              ),
              LinkButton(h, { href: store.url, variant: "outline", size: "sm" }).children(
                m(msg`Open ${{ store: store.store }}`),
              ),
            ),
          ],
        }),
      ),
  });
}

function AboutSettingsView(h: CoreFormH, { m, model, server }: CoreFormContext) {
  const hostedChannel = hostedAppChannel();
  return [
    Settings.Section(h, {
      id: "about",
      title: m(msg("App")),
      children: [
        server?.managedOrganization && expectsPrimaryEnvironment()
          ? Settings.Row(h, {
              title: m(msg("Organization")),
              description: m(
                msg`This environment is managed by ${{ organization: server.managedOrganization }}. Some settings and features follow its policy.`,
              ),
              control: server.managedSupportUrl
                ? LinkButton(h, {
                    href: server.managedSupportUrl,
                    variant: "outline",
                    size: "compact",
                  }).children(m(msg("Get help")))
                : null,
            })
          : null,
        isElectron
          ? DesktopUpdateSettingsRows(h, {
              props: { fallbackVersion: server?.serverVersion ?? null },
            })
          : hostedChannel !== null
            ? AboutHostedRows(h, { props: { version: APP_VERSION, channel: hostedChannel } })
            : h.div
                .attr("id", "app-version")
                .class("px-3 py-3 sm:px-4")
                .children(
                  h.h3
                    .class("text-sm font-medium text-foreground")
                    .children(AboutVersionTitle(h, { props: { version: APP_VERSION } })),
                  h.p
                    .class("mt-1 text-xs text-muted-foreground")
                    .children(m(msg("Current version of the application."))),
                ),
        isElectron ? DesktopCliCommandRow(h, {}) : null,
        Settings.Row(h, {
          id: "mobile-app",
          title: settingTitle("mobile-app", m),
          description: m(msg("Connect to your server from your phone or tablet.")),
          control: h.div
            .class("flex items-center gap-2")
            .children(MOBILE_STORES.map((store) => StoreButton(h, m, store, model))),
        }),
        // The Welcome page sets up this computer, so it needs one (apps/web's primary check).
        server && expectsPrimaryEnvironment()
          ? Settings.Row(h, {
              id: "welcome-page",
              title: settingTitle("welcome-page", m),
              description: m(msg("See your agents, import projects, and set up your phone.")),
              control: Button(h, {
                variant: "outline",
                size: "compact",
                onPress: CoreFormMessage.PressedOpenSection({ section: WELCOME_SECTION }),
              }).children(m(msg("Open"))),
            })
          : null,
      ],
    }),
    Settings.Section(h, {
      id: "legal",
      title: m(msg("Legal")),
      children: [
        Settings.Row(h, {
          id: "privacy-policy",
          title: settingTitle("privacy-policy", m),
          description:
            server?.managedTelemetryOff && server.managedOrganization
              ? m(
                  msg`How we handle your data. ${{
                    telemetryOff: m(
                      msg`${{ organization: server.managedOrganization }} turned off product usage data.`,
                    ),
                  }}`,
                )
              : m(
                  msg(
                    "How we handle your data, including the pseudonymous product usage data T3 Code collects.",
                  ),
                ),
          control: LinkButton(h, {
            href: PRIVACY_POLICY_URL,
            variant: "outline",
            size: "compact",
          }).children(m(msg("View policy"))),
        }),
        Settings.Row(h, {
          id: "open-source-licenses",
          title: settingTitle("open-source-licenses", m),
          description: m(
            msg("Notices for dependencies, assets, and optional tools used by T3 Code."),
          ),
          control: Button(h, {
            variant: "outline",
            size: "compact",
            onPress: CoreFormMessage.PressedOpenSection({ section: "open-source-licenses" }),
          }).children(m(msg("View licenses"))),
        }),
      ],
    }),
  ];
}

export const AboutSettings = makeCoreSettingsForm({
  name: "AboutSettings",
  server: true,
  view: AboutSettingsView,
});
