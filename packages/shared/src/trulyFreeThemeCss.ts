const svgDataUri = (svg: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(svg.replaceAll(/\s+/g, " ").trim())}")`;

const TRULY_FREE_WORDMARK_DATA_URI =
  'url("data:image/png;base64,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")';

const TRULY_FREE_MARK_PATH =
  "M352.815 66.3309C326.962 102.261 312.935 119.783 276.55 119.783C240.165 119.783 203.684 119.712 167.227 119.712C148.436 96.9709 114.756 93.7633 92.0156 112.554L106.45 130.029C70.0889 130.029 56.0615 147.575 30.209 183.481C70.4719 183.481 110.711 183.505 150.998 183.505L193.87 234.707C213.403 258.764 212.134 294.91 200.931 316.741C239.902 287.083 265.251 236.91 228.459 192.984L220.632 183.649L242.726 183.553C279.111 183.553 293.138 166.031 318.991 130.1C271.284 130.1 223.576 130.076 175.845 130.053L167.203 119.735C167.203 90.2205 191.117 66.307 220.632 66.307C220.632 66.2591 341.756 66.3309 352.815 66.3309Z";

const LIGHT_WATERMARK = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-12 -12 407 407">
    <path fill-rule="evenodd" clip-rule="evenodd" d="${TRULY_FREE_MARK_PATH}" fill="#006CD8" opacity=".045"/>
  </svg>`,
);

const DARK_WATERMARK = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-12 -12 407 407">
    <path fill-rule="evenodd" clip-rule="evenodd" d="${TRULY_FREE_MARK_PATH}" fill="#3898FF" opacity=".06"/>
  </svg>`,
);

// Old Mission Point Lighthouse (Traverse City, MI) perched on Old Mission Peninsula with northern pines.
const LIGHT_LIGHTHOUSE = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 180">
    <path d="M0 180 V152 Q52 138 106 144 Q160 150 210 140 V180 Z" fill="#DFEAF6"/>
    <g fill="#E5EFF9">
      <polygon points="24,104 12,130 18,130 8,150 40,150 30,130 36,130"/>
      <polygon points="44,116 35,136 40,136 32,152 56,152 48,136 53,136"/>
      <polygon points="178,108 167,132 173,132 164,150 192,150 183,132 189,132"/>
      <polygon points="196,120 188,138 192,138 186,150 206,150 200,138 204,138"/>
    </g>
    <g fill="#D8E5F3">
      <rect x="64" y="80" width="8" height="24"/>
      <polygon points="54,154 54,104 101,74 148,104 148,154"/>
      <rect x="88" y="38" width="26" height="46"/>
      <rect x="82" y="34" width="38" height="4" rx="1"/>
      <rect x="85" y="28" width="1.6" height="6"/>
      <rect x="115.4" y="28" width="1.6" height="6"/>
      <polygon points="90,18 101,8 112,18"/>
      <rect x="100.2" y="2" width="1.6" height="7"/>
    </g>
    <rect x="91" y="18" width="20" height="16" fill="#7FB5EB" opacity=".75"/>
    <g fill="#F4F8FD">
      <rect x="96" y="18" width="1.4" height="16"/>
      <rect x="104.6" y="18" width="1.4" height="16"/>
      <rect x="97" y="48" width="8" height="12" rx="4"/>
      <rect x="66" y="114" width="9" height="14" rx="1"/>
      <rect x="96.5" y="114" width="9" height="14" rx="1"/>
      <rect x="127" y="114" width="9" height="14" rx="1"/>
      <rect x="97" y="92" width="8" height="10" rx="4"/>
    </g>
  </svg>`,
);

const DARK_LIGHTHOUSE = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 180">
    <defs>
      <filter id="g" x="-80%" y="-80%" width="260%" height="260%">
        <feGaussianBlur stdDeviation="5"/>
      </filter>
      <linearGradient id="bl" x1="1" y1=".5" x2="0" y2=".5">
        <stop offset="0" stop-color="#8CC8FF" stop-opacity=".28"/>
        <stop offset="1" stop-color="#8CC8FF" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="br" x1="0" y1=".5" x2="1" y2=".5">
        <stop offset="0" stop-color="#8CC8FF" stop-opacity=".22"/>
        <stop offset="1" stop-color="#8CC8FF" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <polygon points="91,26 0,8 0,44" fill="url(#bl)"/>
    <polygon points="111,26 210,12 210,40" fill="url(#br)"/>
    <path d="M0 180 V152 Q52 138 106 144 Q160 150 210 140 V180 Z" fill="#12161D"/>
    <g fill="#171C24">
      <polygon points="24,104 12,130 18,130 8,150 40,150 30,130 36,130"/>
      <polygon points="44,116 35,136 40,136 32,152 56,152 48,136 53,136"/>
      <polygon points="178,108 167,132 173,132 164,150 192,150 183,132 189,132"/>
      <polygon points="196,120 188,138 192,138 186,150 206,150 200,138 204,138"/>
    </g>
    <g fill="#13171E">
      <rect x="64" y="80" width="8" height="24"/>
      <polygon points="54,154 54,104 101,74 148,104 148,154"/>
      <rect x="88" y="38" width="26" height="46"/>
      <rect x="82" y="34" width="38" height="4" rx="1"/>
      <rect x="85" y="28" width="1.6" height="6"/>
      <rect x="115.4" y="28" width="1.6" height="6"/>
      <polygon points="90,18 101,8 112,18"/>
      <rect x="100.2" y="2" width="1.6" height="7"/>
    </g>
    <rect x="91" y="18" width="20" height="16" fill="#63B3FF" filter="url(#g)" opacity=".9"/>
    <rect x="91" y="18" width="20" height="16" fill="#D8EEFF" opacity=".92"/>
    <g fill="#10141A">
      <rect x="96" y="18" width="1.4" height="16"/>
      <rect x="104.6" y="18" width="1.4" height="16"/>
    </g>
    <g fill="#2A3444">
      <rect x="97" y="48" width="8" height="12" rx="4"/>
      <rect x="66" y="114" width="9" height="14" rx="1"/>
      <rect x="96.5" y="114" width="9" height="14" rx="1"/>
      <rect x="127" y="114" width="9" height="14" rx="1"/>
      <rect x="97" y="92" width="8" height="10" rx="4"/>
    </g>
  </svg>`,
);

// Grand Traverse Bay schooner (inspired by Tall Ship Manitou) and West Bay sailboat.
const LIGHT_BAY_SAILS = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 230 120">
    <g fill="#DDE8F5">
      <polygon points="104,22 146,84 104,84"/>
      <polygon points="98,16 101,16 101,92 98,92"/>
      <polygon points="62,24 65,24 65,92 62,92"/>
      <polygon points="68,30 95,40 95,86 68,86"/>
      <polygon points="28,44 59,36 59,86 28,86"/>
      <polygon points="184,48 206,88 184,88"/>
      <polygon points="168,58 181,52 181,88 168,88"/>
    </g>
    <g fill="#CEDDEF">
      <path d="M22 92 H134 L152 84 L136 96 L124 104 H42 L26 98 Z"/>
      <path d="M164 92 H210 L204 98 H170 Z"/>
    </g>
    <g fill="#E4EEF9">
      <rect x="14" y="108" width="128" height="2" rx="1"/>
      <rect x="38" y="113" width="84" height="1.6" rx=".8"/>
      <rect x="158" y="102" width="58" height="1.8" rx=".9"/>
    </g>
  </svg>`,
);

const DARK_BAY_SAILS = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 230 120">
    <g fill="#232A36">
      <polygon points="104,22 146,84 104,84"/>
      <polygon points="98,16 101,16 101,92 98,92"/>
      <polygon points="62,24 65,24 65,92 62,92"/>
      <polygon points="68,30 95,40 95,86 68,86"/>
      <polygon points="28,44 59,36 59,86 28,86"/>
      <polygon points="184,48 206,88 184,88"/>
      <polygon points="168,58 181,52 181,88 168,88"/>
    </g>
    <g fill="#13171E">
      <path d="M22 92 H134 L152 84 L136 96 L124 104 H42 L26 98 Z"/>
      <path d="M164 92 H210 L204 98 H170 Z"/>
    </g>
    <g fill="#2D3B50" opacity=".45">
      <rect x="14" y="108" width="128" height="2" rx="1"/>
      <rect x="38" y="113" width="84" height="1.6" rx=".8"/>
      <rect x="158" y="102" width="58" height="1.8" rx=".9"/>
    </g>
  </svg>`,
);

// Sleeping Bear Dunes, Old Mission Peninsula cherry bluffs, and calm Grand Traverse Bay shoreline.
const LIGHT_DUNES = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 130" preserveAspectRatio="none">
    <path d="M0 64 C110 38 220 28 340 42 C460 56 560 78 690 74 C840 70 960 48 1120 52 C1270 56 1420 72 1600 62 L1600 130 L0 130 Z" fill="#EEF4FB"/>
    <path d="M0 84 C180 68 340 76 520 88 C700 100 880 76 1080 80 C1280 84 1440 74 1600 82 L1600 130 L0 130 Z" fill="#E5EFFA"/>
    <path d="M0 104 C260 98 540 106 820 102 C1100 98 1360 106 1600 100 L1600 130 L0 130 Z" fill="#DCE9F7"/>
  </svg>`,
);

const DARK_DUNES = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 130" preserveAspectRatio="none">
    <path d="M0 64 C110 38 220 28 340 42 C460 56 560 78 690 74 C840 70 960 48 1120 52 C1270 56 1420 72 1600 62 L1600 130 L0 130 Z" fill="#1C212A"/>
    <path d="M0 84 C180 68 340 76 520 88 C700 100 880 76 1080 80 C1280 84 1440 74 1600 82 L1600 130 L0 130 Z" fill="#181D25"/>
    <path d="M0 104 C260 98 540 106 820 102 C1100 98 1360 106 1600 100 L1600 130 L0 130 Z" fill="#14181F"/>
    <path d="M0 104 C260 98 540 106 820 102 C1100 98 1360 106 1600 100" fill="none" stroke="#38557A" stroke-width="1.4" opacity=".35"/>
  </svg>`,
);

export const TRULY_FREE_THEME_CSS = [
  `:root { --tf-logo: ${TRULY_FREE_WORDMARK_DATA_URI}; --tf-wm: ${LIGHT_WATERMARK}; --tf-lighthouse: ${LIGHT_LIGHTHOUSE}; --tf-bay: ${LIGHT_BAY_SAILS}; --tf-dunes: ${LIGHT_DUNES}; --tf-sky: linear-gradient(to top, rgba(0,108,216,.065), rgba(9,121,105,.018) 140px, transparent 250px); }`,
  `.dark { --tf-wm: ${DARK_WATERMARK}; --tf-lighthouse: ${DARK_LIGHTHOUSE}; --tf-bay: ${DARK_BAY_SAILS}; --tf-dunes: ${DARK_DUNES}; --tf-sky: linear-gradient(to top, rgba(0,108,216,.11), rgba(32,201,151,.035) 135px, transparent 280px); }`,
  // The bot pane spans both gutters and the details card. Paint one scene across it.
  `[data-bot-pane] [data-chat-workspace], [data-bot-pane] [data-workspace-area="conversation"] { background-color: transparent !important; }`,
  `[data-bot-pane], [data-workspace-area="conversation"]:not([data-bot-pane] *) { background-image: var(--tf-wm), var(--tf-lighthouse), var(--tf-bay), var(--tf-dunes), var(--tf-sky) !important; background-repeat: no-repeat !important; background-position: center 42%, right 5% bottom 0, left 4% bottom 24px, center bottom, center bottom !important; background-size: min(290px, 44%) auto, auto 152px, auto 108px, 100% 132px, 100% 100% !important; }`,
  // Omit the center watermark once messages are visible so it never competes with text or tables.
  `[data-bot-pane]:has([data-assistant-citation-viewport]), [data-workspace-area="conversation"]:not([data-bot-pane] *):has([data-assistant-citation-viewport]) { background-image: var(--tf-lighthouse), var(--tf-bay), var(--tf-dunes), var(--tf-sky) !important; background-position: right 5% bottom 0, left 4% bottom 24px, center bottom, center bottom !important; background-size: auto 152px, auto 108px, 100% 132px, 100% 100% !important; }`,
  `.dark .chat-markdown a { color: #66B2FF; }`,
  `:root:not(.dark) .chat-markdown a { color: #0056B3; }`,
  `[data-hub-rail] { background-image: linear-gradient(90deg, #001E57, #006CD8) !important; background-repeat: no-repeat !important; background-position: top left !important; background-size: 100% 2px !important; }`,
  `.dark [data-slot="sidebar-inner"] { background-color: #1A1E24 !important; background-image: linear-gradient(90deg, #006CD8, #4BA3FF 50%, #20C997 82%, #006CD8) !important; background-repeat: no-repeat !important; background-position: top left !important; background-size: 100% 2px !important; }`,
  `:root:not(.dark) [data-slot="sidebar-inner"] { background-color: #F1F5F9 !important; background-image: linear-gradient(90deg, #006CD8, #097969) !important; background-repeat: no-repeat !important; background-position: top left !important; background-size: 100% 2px !important; }`,
  `span:has(> svg[aria-label="T3"]) { display: inline-block !important; width: 112px !important; height: 19px !important; flex: none !important; -webkit-mask: var(--tf-logo) center / contain no-repeat; mask: var(--tf-logo) center / contain no-repeat; }`,
  `.dark span:has(> svg[aria-label="T3"]) { background: linear-gradient(100deg, #FFFFFF 45%, #8CC8FF) !important; }`,
  `:root:not(.dark) span:has(> svg[aria-label="T3"]) { background: linear-gradient(100deg, #001E57 20%, #006CD8 85%) !important; }`,
  `span:has(> svg[aria-label="T3"]) > * { display: none !important; }`,
  `.dark [data-slot="sidebar"] [data-slot="button"] { color: #F0F3F8 !important; }`,
  `:root:not(.dark) [data-slot="sidebar"] [data-slot="button"] { color: #091E42 !important; }`,
  `.dark [data-slot="sidebar"] [data-slot="toggle-group"][data-variant="segmented"] { background-color: #13161B !important; border-color: #323842 !important; }`,
  `.dark [data-slot="sidebar"] [data-slot="toggle-group"][data-variant="segmented"] [data-slot="toggle"][data-pressed] { background-color: #2C3544 !important; border-color: rgba(75,163,255,.4) !important; color: #FFFFFF !important; }`,
  `:root:not(.dark) [data-slot="sidebar"] [data-slot="toggle-group"][data-variant="segmented"] { background-color: #DCE8F6 !important; border-color: #C2D5EB !important; }`,
  `:root:not(.dark) [data-slot="sidebar"] [data-slot="toggle-group"][data-variant="segmented"] [data-slot="toggle"][data-pressed] { background-color: #FFFFFF !important; border-color: #C2D5EB !important; color: #091E42 !important; }`,
  `[data-slot="sidebar"] [data-slot="button"] svg.lucide { stroke-width: 2.15; opacity: 1 !important; }`,
  `.dark [data-slot="composer-host"] { background-color: #1D2128 !important; border-color: #3A424F !important; }`,
  `:root:not(.dark) [data-slot="composer-host"] { background-color: #FFFFFF !important; border-color: #C8D9EC !important; box-shadow: 0 1px 2px rgba(0,30,87,.05), 0 4px 14px rgba(0,108,216,.07); }`,
  `.dark [data-thread-details-card] { background-color: #1D2128 !important; }`,
  `:root:not(.dark) [data-thread-details-card] { background-color: #FFFFFF !important; }`,
  `.dark [data-bot-message-bubble] { background-color: #1D2128 !important; }`,
  `:root:not(.dark) [data-bot-message-bubble] { background-color: #F4F7FB !important; }`,
  `.dark [data-user-message-bubble] { background-color: #1C3557 !important; color: #F4F8FE !important; box-shadow: inset 0 0 0 1px rgba(75,163,255,.32); }`,
  `:root:not(.dark) [data-user-message-bubble] { background-color: #E3EFFC !important; color: #062047 !important; box-shadow: inset 0 0 0 1px rgba(0,108,216,.14); }`,
  `[data-chat-composer-form] button[type="submit"] { background: #006CD8 !important; background-image: none !important; color: #FFFFFF !important; border-color: #006CD8 !important; opacity: 1 !important; }`,
  `:root:not(.dark) [data-chat-composer-form] button[type="submit"]:hover { background: #0056B3 !important; }`,
  `.dark [data-chat-composer-form] button[type="submit"] { box-shadow: 0 0 12px rgba(0,108,216,.45); }`,
  `.dark [data-chat-composer-form] button[type="submit"]:hover { background: #0B78E8 !important; box-shadow: 0 0 18px rgba(75,163,255,.6); }`,
  `:root:not(.dark) [data-chat-composer-form] button[type="submit"] { box-shadow: 0 1px 6px rgba(0,108,216,.30); }`,
  `[data-slot="composer-host"] { transition: box-shadow .25s ease, border-color .25s ease; }`,
  `.dark [data-slot="composer-host"]:focus-within { border-color: #4BA3FF !important; box-shadow: 0 0 0 1px rgba(75,163,255,.65), 0 0 26px 3px rgba(0,108,216,.24) !important; }`,
  `:root:not(.dark) [data-slot="composer-host"]:focus-within { border-color: #006CD8 !important; box-shadow: 0 0 0 1px rgba(0,108,216,.55), 0 0 22px 2px rgba(0,108,216,.18) !important; }`,
  `.dark ::selection { background: rgba(75,163,255,.34); }`,
  `:root:not(.dark) ::selection { background: rgba(0,108,216,.20); }`,
  `.dark [data-slot="scroll-area-thumb"] { background-color: #3C4350 !important; }`,
  `:root:not(.dark) [data-slot="scroll-area-thumb"] { background-color: #BFD2E8 !important; }`,
].join("\n");
