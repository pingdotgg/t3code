//! Right-panel header matching real Conn (`RightPanelTabs.tsx` + `PanelLayoutControls.tsx`):
//! open-panel tabs, `+` add-panel button with a `dropdown-glass` menu, and far-right
//! maximize and close/toggle controls. Bottom-dock is deferred (`docs/scope.md` #16), so its
//! button is not drawn.

use std::rc::Rc;

use conn_state::{PanelSurface, RightPanelTab};
use conn_theme::{Appearance, Tokens};
use gpui_kit::TestSupportExt as _;
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::{
    App, Hsla, InteractiveElement, IntoElement, MouseButton, ParentElement, SharedString, Styled,
    Window, WindowControlArea, deferred, div, px,
};

use super::addons::{DEFAULT_ADDON_ICON, PanelAddon};
use super::color::to_hsla;
use crate::a11y::ConnA11yExt as _;
use crate::panels::chrome::{ConnTooltipExt as _, FloatingSurfaceExt as _};

/// Header height (`--shell-header-height`, 44px).
pub(crate) const HEADER_HEIGHT_PX: f32 = 44.0;
/// Left inset on the tab strip (`pl-2`, 8px). Combined with the tab's `pl-2` (8px),
/// the first tab icon starts at 16px, aligning with panel content below.
const HEADER_PAD_START_PX: f32 = 8.0;
/// Right inset for the far-right layout controls (`--workspace-controls-right`, 11px).
const HEADER_PAD_END_PX: f32 = 11.0;
/// Open-panel tab height (`h-7`, 28px) and max width (`max-w-40`, 160px).
const TAB_HEIGHT_PX: f32 = 28.0;
const TAB_MAX_WIDTH_PX: f32 = 160.0;
/// Tab pill corner radius (`rounded-lg`, 8px).
const TAB_RADIUS_PX: f32 = 8.0;
/// Right-panel control button corner radius (`--control-radius: 6px`).
pub(crate) use conn_ui::chrome::CONTROL_RADIUS_PX;
/// Add-panel `+` trigger button size (`size="icon-xs"` -> `sm:size-6`, 24px).
const ADD_BUTTON_SIZE_PX: f32 = 24.0;
/// Far-right layout toggle button size (`size="sm"` -> `sm:h-7 sm:min-w-7`, 28px).
const LAYOUT_BUTTON_SIZE_PX: f32 = 28.0;
/// Tab label font size (`text-sm`, 14px / 20px line height).
const TAB_FONT_SIZE_PX: f32 = 14.0;
const TAB_LINE_HEIGHT_PX: f32 = 20.0;
/// Standard header/tab icon size (`size-4`, 16px).
const HEADER_ICON_PX: f32 = 16.0;
/// Gap between a tab's icon slot and title (`gap-1`).
const TAB_GAP_PX: f32 = 4.0;
/// The tab's icon slot, which shows the close `X` while the tab is hovered
/// (`PanelTabCloseButton`: `size-5`, `rounded-sm`).
const TAB_CLOSE_SLOT_PX: f32 = 20.0;
const TAB_CLOSE_SLOT_RADIUS_PX: f32 = 4.0;
/// Dropdown-glass menu (`menu.tsx`): `rounded-xl` popup, `p-1` list, `min-w-[10rem]`,
/// `sideOffset={6}`; rows `min-h-7 rounded-lg px-2 py-1 gap-2 text-sm`.
const MENU_RADIUS_PX: f32 = 12.0;
const MENU_ROW_RADIUS_PX: f32 = 8.0;
const MENU_ROW_HEIGHT_PX: f32 = 28.0;
const MENU_MIN_WIDTH_PX: f32 = 160.0;
const MENU_SIDE_OFFSET_PX: f32 = 6.0;
/// Launcher rows (`RightPanelEmptyState`): `h-8` rows in a `max-w-xs` (320px) column.
const LAUNCHER_ROW_HEIGHT_PX: f32 = 32.0;
const LAUNCHER_MAX_WIDTH_PX: f32 = 320.0;
/// Menu row icons draw at 80% opacity (`[&>svg]:opacity-80`); disabled rows at 64%.
const MENU_ICON_OPACITY: f32 = 0.8;
const MENU_DISABLED_OPACITY: f32 = 0.64;
/// `MenuShortcut`: `text-xs font-medium`.
const MENU_SHORTCUT_FONT_PX: f32 = 12.0;

/// Renders a superheroicons 16/solid SVG tinted with `color`.
pub(crate) use conn_ui::icons::superhero_icon;

/// Human-readable label for a right-panel tab (Conn's `surfaceTitle` / menu labels).
#[must_use]
pub(crate) fn panel_tab_label<'a>(tab: &'a RightPanelTab, addons: &'a [PanelAddon]) -> &'a str {
    match tab {
        RightPanelTab::Files => "Files",
        RightPanelTab::Diff => "Diff",
        RightPanelTab::Terminal => "Terminal",
        RightPanelTab::Browser => "Browser",
        RightPanelTab::Api => "API",
        RightPanelTab::Database => "Database",
        RightPanelTab::Mcp => "MCP",
        RightPanelTab::Tasks => "Tasks",
        RightPanelTab::PullRequest => "Pull request",
        RightPanelTab::PullRequests => "Pull requests",
        RightPanelTab::LinkedItems => "Linked items",
        RightPanelTab::Device => "Device",
        RightPanelTab::File => "File",
        RightPanelTab::Addon(id) => addons
            .iter()
            .find(|addon| addon.manifest.id == *id)
            .map_or(id.as_str(), |addon| addon.manifest.name.as_str()),
    }
}

/// The tab title of an open surface: a file's base name, else the surface label.
#[must_use]
pub(crate) fn surface_label(surface: &PanelSurface, addons: &[PanelAddon]) -> String {
    match surface {
        PanelSurface::Kind(tab) => panel_tab_label(tab, addons).to_owned(),
        PanelSurface::File(path) => PanelSurface::file_title(path).to_owned(),
        PanelSurface::Browser(_) => panel_tab_label(&RightPanelTab::Browser, addons).to_owned(),
    }
}

/// The AX id segment of an open tab (`panel.tab.<slug>`): its label, or `browser.<id>` for a
/// browser tab, whose title changes with the page and may repeat.
#[must_use]
pub(crate) fn surface_ax_slug(surface: &PanelSurface, label: &str) -> String {
    match surface {
        PanelSurface::Browser(id) => format!("browser.{id}"),
        PanelSurface::Kind(RightPanelTab::Addon(id)) => format!("addon.{id}"),
        _ => label.to_ascii_lowercase().replace(' ', "-"),
    }
}

/// The tab icon of an open surface: a file's Pierre type icon, else the surface icon.
#[must_use]
pub(crate) fn surface_icon_path(
    surface: &PanelSurface,
    addons: &[PanelAddon],
    appearance: Appearance,
) -> &'static str {
    match surface {
        PanelSurface::Kind(tab) => panel_tab_icon_path(tab, addons),
        PanelSurface::File(path) => crate::file_icons::file_icon(path, appearance).asset,
        PanelSurface::Browser(_) => panel_tab_icon_path(&RightPanelTab::Browser, addons),
    }
}

/// The tab icon element: a Pierre icon in its own colours, else a glyph tinted with `color`.
fn surface_icon(asset: &'static str, color: Hsla) -> gpui_kit::AnyElement {
    if crate::file_icons::is_file_icon_asset(asset) {
        crate::file_icons::icon_img(asset, HEADER_ICON_PX).into_any_element()
    } else {
        superhero_icon(asset, HEADER_ICON_PX, color).into_any_element()
    }
}

/// Icon asset for a right-panel tab: superheroicons 16/solid through Conn's manifest
/// (`Globe` browser (globe with grid), `Webhook`, `Database`, `ListTodo` checklist, `TerminalSquare`, `Files`,
/// `FileDiff`, pull request, link, `Smartphone`), and the MCP brand mark.
#[must_use]
pub(crate) fn panel_tab_icon_path(tab: &RightPanelTab, addons: &[PanelAddon]) -> &'static str {
    match tab {
        RightPanelTab::Files => "superhero/files.svg",
        RightPanelTab::Diff => "superhero/file-diff.svg",
        RightPanelTab::Terminal => "superhero/terminal-window.svg",
        RightPanelTab::Browser => "superhero/globe.svg",
        RightPanelTab::Api => "superhero/webhook.svg",
        RightPanelTab::Database => "superhero/database.svg",
        RightPanelTab::Mcp => "brand/mcp.svg",
        RightPanelTab::Tasks => "superhero/checklist.svg",
        RightPanelTab::PullRequest | RightPanelTab::PullRequests => "superhero/pull-request.svg",
        RightPanelTab::LinkedItems => "superhero/link.svg",
        RightPanelTab::Device => "superhero/phone.svg",
        RightPanelTab::File => "superhero/file.svg",
        RightPanelTab::Addon(id) => addons
            .iter()
            .find(|addon| addon.manifest.id == *id)
            .map_or(DEFAULT_ADDON_ICON, PanelAddon::icon_path),
    }
}

/// One row of the surface list: the `+` menu and the empty-panel launcher draw the same rows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PanelMenuItem {
    pub(crate) tab: RightPanelTab,
    pub(crate) label: String,
    pub(crate) icon: &'static str,
    pub(crate) shortcut: &'static str,
    /// Offered as enabled; the rest show dimmed, as in Conn.
    pub(crate) available: bool,
}

impl PanelMenuItem {
    /// The AX identifier suffix: `Pull request` -> `pull-request`, add-ons -> `addon.<id>`.
    fn slug(&self) -> String {
        match &self.tab {
            RightPanelTab::Addon(id) => format!("addon.{id}"),
            _ => self.label.to_ascii_lowercase().replace(' ', "-"),
        }
    }
}

/// The surface list in Conn's order (`RightPanelTab::MENU_ORDER`), followed by discovered
/// add-on panels, the single source for the `+` menu and the launcher.
#[must_use]
pub(crate) fn panel_menu_items(
    available_tabs: &[RightPanelTab],
    addons: &[PanelAddon],
    has_project: bool,
) -> Vec<PanelMenuItem> {
    let api_client = super::api_client_addon(addons).filter(|addon| {
        super::is_tab_enabled(&RightPanelTab::Api) && (has_project || !addon.manifest.needs_project)
    });
    let mut items: Vec<PanelMenuItem> = RightPanelTab::MENU_ORDER
        .into_iter()
        .filter(super::is_tab_enabled)
        .filter(|tab| has_project || !tab.needs_project())
        .map(|tab| {
            let shortcut = tab.menu_shortcut();
            // The API Client add-on takes the native API row's place and shortcut.
            if tab == RightPanelTab::Api
                && let Some(addon) = api_client
            {
                let tab = RightPanelTab::Addon(addon.manifest.id.clone());
                let available = available_tabs.contains(&tab);
                return PanelMenuItem {
                    tab,
                    label: addon.manifest.name.clone(),
                    icon: addon.icon_path(),
                    shortcut,
                    available,
                };
            }
            let label = panel_tab_label(&tab, addons).to_owned();
            let icon = panel_tab_icon_path(&tab, addons);
            let available = available_tabs.contains(&tab);
            PanelMenuItem {
                tab,
                label,
                icon,
                shortcut,
                available,
            }
        })
        .collect();

    for addon in addons {
        if !has_project && addon.manifest.needs_project {
            continue;
        }
        if api_client.is_some_and(|client| client.manifest.id == addon.manifest.id) {
            continue;
        }
        let tab = RightPanelTab::Addon(addon.manifest.id.clone());
        let available = available_tabs.contains(&tab);
        items.push(PanelMenuItem {
            tab,
            label: addon.manifest.name.clone(),
            icon: addon.icon_path(),
            shortcut: "",
            available,
        });
    }

    items
}

/// Route / Orbit-instance switcher state for an active external web-panel add-on.
pub(crate) struct PanelRouteSwitcher<'a> {
    pub(crate) panel_id: &'a str,
    pub(crate) active_url: &'a str,
    pub(crate) default_url: Option<&'a str>,
    pub(crate) is_preview: bool,
    pub(crate) orbit_project: Option<&'a str>,
    pub(crate) instances: &'a [conn_desktop::orbit::OrbitInstanceRoute],
    pub(crate) menu_open: bool,
    pub(crate) on_toggle_menu: Rc<dyn Fn(&mut Window, &mut App)>,
    pub(crate) on_select_route: Rc<dyn Fn(Option<String>, &mut Window, &mut App)>,
    pub(crate) on_reload: Rc<dyn Fn(&mut Window, &mut App)>,
}

/// State passed to [`render_panel_header`].
pub(crate) struct PanelHeaderProps<'a> {
    pub(crate) open_tabs: &'a [PanelSurface],
    /// Each open browser tab's title (`surfaceTitle`).
    pub(crate) browser_titles: &'a [(conn_state::BrowserTabId, String)],
    pub(crate) active_tab: &'a PanelSurface,
    pub(crate) maximized: bool,
    /// The panel is maximized while the sidebar is collapsed, so the header owns the window's
    /// top-left corner: it clears the macOS traffic lights (`90px`) and shows the `PanelLeft`
    /// sidebar reopen button, as Conn's chat header does.
    pub(crate) owns_window_leading_edge: bool,
    pub(crate) panel_open: bool,
    pub(crate) add_menu_open: bool,
    /// Surfaces the add menu offers as enabled; the rest show dimmed, as in Conn.
    pub(crate) available_tabs: &'a [RightPanelTab],
    /// Discovered web-panel add-ons offered in the add menu and used for add-on tab labels/icons.
    pub(crate) addons: &'a [PanelAddon],
    /// The thread has a project. Without one the add menu and launcher leave out the surfaces
    /// that need one (Files and project-only add-ons) instead of dimming them.
    pub(crate) has_project: bool,
    /// The machine the shown thread's terminal runs on; the Terminal tab reads `Terminal · name`.
    pub(crate) terminal_machine: Option<&'a str>,
    /// Optional route / Orbit instance switcher shown when an external web-panel add-on is active.
    pub(crate) route_switcher: Option<PanelRouteSwitcher<'a>>,
    pub(crate) tokens: &'a Tokens,
}

/// Callbacks emitted by [`render_panel_header`].
#[derive(Clone)]
pub(crate) struct PanelHeaderCallbacks {
    pub(crate) on_select_tab: Rc<dyn Fn(PanelSurface, &mut Window, &mut App)>,
    pub(crate) on_close_tab: Option<Rc<dyn Fn(PanelSurface, &mut Window, &mut App)>>,
    pub(crate) on_toggle_add_menu: Rc<dyn Fn(&mut Window, &mut App)>,
    pub(crate) on_add_tab: Rc<dyn Fn(RightPanelTab, &mut Window, &mut App)>,
    pub(crate) on_toggle_maximize: Rc<dyn Fn(&mut Window, &mut App)>,
    pub(crate) on_toggle_panel: Rc<dyn Fn(&mut Window, &mut App)>,
    /// Reopens the sidebar (shown only when [`PanelHeaderProps::owns_window_leading_edge`]).
    pub(crate) on_open_sidebar: Rc<dyn Fn(&mut Window, &mut App)>,
}

/// Renders Conn's 44px right-panel glass header: open tabs, `+` add-panel launcher with
/// `dropdown-glass` menu, and far-right maximize and close/toggle buttons.
pub(crate) fn render_panel_header(
    props: PanelHeaderProps<'_>,
    callbacks: PanelHeaderCallbacks,
) -> impl IntoElement {
    let fg = to_hsla(props.tokens.foreground);
    let muted = to_hsla(props.tokens.muted_foreground);
    let highlight = to_hsla(props.tokens.shell_highlight);

    let mut tab_strip = h_flex()
        .id("right-panel-tab-strip")
        .a11y(gpui_kit::Role::TabList, "panel.tabs", "Right panel tabs")
        .min_w_0()
        .flex_shrink(1.0)
        .h_full()
        .items_center()
        .gap(px(4.0))
        .overflow_x_scroll();

    for (idx, tab) in props.open_tabs.iter().enumerate() {
        let active = tab == props.active_tab;
        let text_color = if active { fg } else { muted };
        let base_label = match tab {
            PanelSurface::Browser(id) => props
                .browser_titles
                .iter()
                .find(|(tab_id, _)| tab_id == id)
                .map_or_else(
                    || surface_label(tab, props.addons),
                    |(_, title)| title.clone(),
                ),
            _ => surface_label(tab, props.addons),
        };
        // The AX id stays `terminal`; only the title names the machine.
        let ax_slug = surface_ax_slug(tab, &base_label);
        let label = match tab {
            PanelSurface::Kind(RightPanelTab::Terminal) => {
                super::terminal_target::header_title(&base_label, props.terminal_machine)
            }
            _ => base_label,
        };
        let icon_path = surface_icon_path(tab, props.addons, props.tokens.appearance);
        let group = SharedString::from(format!("right-panel-tab-group-{idx}"));
        let on_select = callbacks.on_select_tab.clone();
        let on_close_middle = callbacks.on_close_tab.clone();
        let on_close = callbacks.on_close_tab.clone();
        let close_hover = to_hsla(props.tokens.muted);

        // `PanelTabCloseButton`: the surface icon, swapped for an `X` while the tab is hovered.
        let close_slot = div()
            .id(SharedString::from(format!("right-panel-tab-close-{idx}")))
            .a11y_button(format!("panel.tab.{ax_slug}.close"), format!("Close {label}"))
            .relative()
            .flex()
            .flex_shrink_0()
            .size(px(TAB_CLOSE_SLOT_PX))
            .items_center()
            .justify_center()
            .rounded(px(TAB_CLOSE_SLOT_RADIUS_PX))
            .cursor_pointer()
            .hover(move |s| s.bg(close_hover))
            .on_mouse_down(MouseButton::Left, {
                let tab = tab.clone();
                move |_, window, cx| {
                    cx.stop_propagation();
                    if let Some(close) = &on_close {
                        close(tab.clone(), window, cx);
                    }
                }
            })
            // Both glyphs are laid out, stacked; hover only flips visibility. (A hover style
            // that changes `display` would skip prepaint for the newly shown element.)
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .group_hover(group.clone(), |s| s.invisible())
                    .child(surface_icon(icon_path, text_color)),
            )
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .invisible()
                    .group_hover(group.clone(), |s| s.visible())
                    .child(superhero_icon("superhero/close.svg", HEADER_ICON_PX, fg)),
            );

        let tab_ax_id = SharedString::from(format!("panel.tab.{ax_slug}"));
        let tab_el = h_flex()
            .id(SharedString::from(format!(
                "right-panel-tab-{idx}-{ax_slug}"
            )))
            .a11y_tab(tab_ax_id, label.clone(), active)
            .group(group)
            .h(px(TAB_HEIGHT_PX))
            .max_w(px(TAB_MAX_WIDTH_PX))
            .flex_shrink_0()
            .pl(px(8.0))
            .pr(px(8.0))
            .gap(px(TAB_GAP_PX))
            .items_center()
            .rounded(px(TAB_RADIUS_PX))
            .cursor_pointer()
            .text_size(px(TAB_FONT_SIZE_PX))
            .line_height(px(TAB_LINE_HEIGHT_PX))
            .text_color(text_color)
            .when(active, |el| el.bg(highlight))
            .when(!active, |el| {
                el.hover(move |s| s.bg(highlight).text_color(fg))
            })
            .on_mouse_down(MouseButton::Left, {
                let tab = tab.clone();
                move |_, window, cx| {
                    cx.stop_propagation();
                    on_select(tab.clone(), window, cx);
                }
            })
            .on_mouse_down(MouseButton::Middle, {
                let tab = tab.clone();
                move |_, window, cx| {
                    if let Some(close) = &on_close_middle {
                        close(tab.clone(), window, cx);
                    }
                }
            })
            .child(close_slot)
            .child(div().min_w_0().truncate().child(label));

        tab_strip = tab_strip.child(tab_el);
    }

    // Trailing `+` trigger and anchored `dropdown-glass` add-panel menu.
    let on_toggle_add = callbacks.on_toggle_add_menu.clone();
    let add_icon_color = if props.add_menu_open { fg } else { muted };
    let mut add_anchor = div().relative().flex_shrink_0().child(
        div()
            .id("right-panel-add-btn")
            .test_support()
            .a11y_button("panel.add-tab", "Add panel tab")
            .aria_expanded(props.add_menu_open)
            .size(px(ADD_BUTTON_SIZE_PX))
            .rounded(px(CONTROL_RADIUS_PX))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(props.add_menu_open, |el| el.bg(highlight))
            .hover(move |s| s.bg(highlight))
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                cx.stop_propagation();
                on_toggle_add(window, cx);
            })
            .child(superhero_icon(
                "superhero/add.svg",
                HEADER_ICON_PX,
                add_icon_color,
            )),
    );

    if props.add_menu_open {
        add_anchor = add_anchor.child(render_add_panel_menu(
            props.tokens,
            props.available_tabs,
            props.addons,
            props.has_project,
            callbacks.on_add_tab,
        ));
    }

    let mut left_strip = h_flex()
        .flex_1()
        .min_w_0()
        .h_full()
        .items_center()
        .gap(px(4.0));
    if props.owns_window_leading_edge {
        // `AppSidebarLayout.tsx`: the `28x28` `PanelLeft` reopen button at `x = 90px`.
        let on_open_sidebar = callbacks.on_open_sidebar.clone();
        let sidebar_hover = to_hsla(props.tokens.sidebar_row_hover);
        left_strip = left_strip.child(
            div()
                .id("right-panel-open-sidebar")
                .a11y_button("panel.open-sidebar", "Show sidebar")
                .aria_keyshortcuts("Meta+B")
                .size(px(LAYOUT_BUTTON_SIZE_PX))
                .flex()
                .flex_shrink_0()
                .items_center()
                .justify_center()
                .rounded(px(TAB_RADIUS_PX))
                .cursor_pointer()
                .hover(move |s| s.bg(sidebar_hover))
                .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                    cx.stop_propagation();
                    on_open_sidebar(window, cx);
                })
                .conn_tooltip("Show sidebar (⌘B)", props.tokens)
                .child(crate::icons::chrome(
                    gpui_kit::assets::IconName::PanelLeft,
                    muted,
                )),
        );
    }
    let left_strip = left_strip.child(tab_strip).child(add_anchor);

    // Far-right layout controls: maximize/restore and close/toggle right panel.
    let max_icon = if props.maximized {
        "superhero/minimize.svg"
    } else {
        "superhero/maximize.svg"
    };
    let on_max = callbacks.on_toggle_maximize;
    let on_toggle = callbacks.on_toggle_panel;

    let mut right_controls = h_flex()
        .flex_shrink_0()
        .h_full()
        .items_center()
        .gap(px(4.0));

    if let Some(switcher) = props.route_switcher {
        right_controls = right_controls.child(render_route_switcher(switcher, props.tokens));
    }

    let right_controls = right_controls
        .child(header_icon_toggle(
            "right-panel-maximize-btn",
            "panel.maximize",
            if props.maximized {
                "Restore right panel"
            } else {
                "Maximize right panel"
            },
            max_icon,
            props.maximized,
            fg,
            muted,
            highlight,
            on_max,
        ))
        .child(header_icon_toggle(
            "right-panel-toggle-btn",
            "panel.toggle",
            "Toggle right panel",
            "superhero/sidebar-right.svg",
            props.panel_open,
            fg,
            muted,
            highlight,
            on_toggle,
        ));

    h_flex()
        .id("right-panel-header-bar")
        .a11y(
            gpui_kit::Role::Toolbar,
            "panel.header",
            "Right panel header",
        )
        .w_full()
        .h(px(HEADER_HEIGHT_PX))
        .flex_shrink_0()
        .pl(px(if props.owns_window_leading_edge {
            crate::shell::MACOS_TRAFFIC_LIGHTS_INSET_PX
        } else {
            HEADER_PAD_START_PX
        }))
        .pr(px(HEADER_PAD_END_PX))
        .items_center()
        .gap(px(4.0))
        .window_control_area(WindowControlArea::Drag)
        .on_mouse_down(MouseButton::Left, |event, window, _| {
            if event.click_count == 2 {
                window.zoom_window();
            } else {
                window.start_window_move();
            }
        })
        .child(left_strip)
        .child(right_controls)
}

fn compact_route_host(raw_url: &str) -> String {
    if let Ok(parsed) = url::Url::parse(raw_url)
        && let Some(host) = parsed.host_str()
    {
        return match parsed.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.to_owned(),
        };
    }
    raw_url
        .strip_prefix("https://")
        .or_else(|| raw_url.strip_prefix("http://"))
        .unwrap_or(raw_url)
        .trim_end_matches('/')
        .to_owned()
}

fn route_pill_label(switcher: &PanelRouteSwitcher<'_>) -> String {
    if let Some(matched) = switcher
        .instances
        .iter()
        .find(|inst| inst.url.trim() == switcher.active_url.trim())
    {
        return matched.name.clone();
    }
    if !switcher.is_preview && switcher.orbit_project.is_some() {
        return "default".to_owned();
    }
    compact_route_host(switcher.active_url)
}

fn render_route_switcher(switcher: PanelRouteSwitcher<'_>, tokens: &Tokens) -> impl IntoElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let highlight = to_hsla(tokens.shell_highlight);
    let warning = to_hsla(tokens.warning);
    let accent = to_hsla(tokens.accent);
    let pill_label = route_pill_label(&switcher);
    let tooltip = if switcher.is_preview {
        format!("Preview route: {} (click to switch)", switcher.active_url)
    } else {
        format!("Route: {} (click to switch)", switcher.active_url)
    };
    let on_toggle = switcher.on_toggle_menu.clone();
    let trigger_color = if switcher.is_preview || switcher.menu_open {
        fg
    } else {
        muted
    };

    let trigger = h_flex()
        .id(SharedString::from(format!(
            "right-panel-route-btn-{}",
            switcher.panel_id
        )))
        .test_support()
        .a11y_button(
            format!("panel.route.{}", switcher.panel_id),
            format!("Panel route: {pill_label}"),
        )
        .aria_expanded(switcher.menu_open)
        .h(px(ADD_BUTTON_SIZE_PX))
        .max_w(px(150.0))
        .px(px(7.0))
        .gap(px(5.0))
        .items_center()
        .rounded(px(CONTROL_RADIUS_PX))
        .cursor_pointer()
        .text_size(px(12.0))
        .font_weight(gpui_kit::FontWeight::MEDIUM)
        .text_color(trigger_color)
        .when(switcher.is_preview, |el| {
            el.bg(to_hsla(tokens.warning.with_alpha(0.14)))
                .border_1()
                .border_color(to_hsla(tokens.warning.with_alpha(0.32)))
        })
        .when(!switcher.is_preview && switcher.menu_open, |el| {
            el.bg(highlight)
        })
        .hover(move |s| s.bg(highlight).text_color(fg))
        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
            cx.stop_propagation();
            on_toggle(window, cx);
        })
        .conn_tooltip(tooltip, tokens)
        .child(if switcher.is_preview {
            div()
                .size(px(6.0))
                .flex_shrink_0()
                .rounded(px(99.0))
                .bg(warning)
                .into_any_element()
        } else {
            superhero_icon("superhero/globe.svg", 12.0, muted).into_any_element()
        })
        .child(div().min_w_0().truncate().child(pill_label));

    let mut anchor = div().relative().flex_shrink_0().child(trigger);
    if !switcher.menu_open {
        return anchor;
    }

    let overlay_bg = to_hsla(tokens.popover);
    let glass_border = to_hsla(tokens.foreground.with_alpha(0.08));
    let divider_color = to_hsla(tokens.shell_divider);
    let menu_highlight = crate::sidebar::thread_menu::MenuHighlight::new(tokens);
    let shadow = dropdown_glass_shadow(tokens);

    let heading = match switcher.orbit_project {
        Some(slug) => format!("Orbit · {slug}"),
        None => "Panel route".to_owned(),
    };

    let mut list = div()
        .id("right-panel-route-menu")
        .test_support()
        .a11y(
            gpui_kit::Role::Menu,
            "panel.route-menu",
            "Switch panel route",
        )
        .flex()
        .flex_col()
        .min_w(px(240.0))
        .max_w(px(320.0))
        .p(px(4.0))
        .rounded(px(MENU_RADIUS_PX))
        .bg(overlay_bg)
        .border_1()
        .border_color(glass_border)
        .shadow(vec![shadow])
        .floating_surface()
        .child(
            div()
                .px(px(8.0))
                .py(px(4.0))
                .text_size(px(11.0))
                .font_weight(gpui_kit::FontWeight::SEMIBOLD)
                .text_color(muted)
                .child(heading),
        );

    let active_trimmed = switcher.active_url.trim();
    let default_trimmed = switcher.default_url.map(str::trim);

    // 1. Canonical default route row.
    if let Some(default_url) = default_trimmed {
        let selected = !switcher.is_preview || active_trimmed == default_url;
        let on_select = switcher.on_select_route.clone();
        let subtitle = compact_route_host(default_url);
        list = list.child(route_menu_row(
            "right-panel-route-default",
            "panel.route-menu.default",
            "default",
            &subtitle,
            selected,
            fg,
            muted,
            accent,
            menu_highlight,
            Rc::new(move |window, cx| on_select(None, window, cx)),
        ));
    }

    // 2. Orbit instances for the backing project (skipping duplicates of `default_url`).
    let mut matched_active_in_list = default_trimmed == Some(active_trimmed);
    for inst in switcher.instances {
        let inst_url = inst.url.trim();
        if default_trimmed == Some(inst_url) {
            continue;
        }
        let selected = active_trimmed == inst_url;
        if selected {
            matched_active_in_list = true;
        }
        let target = inst_url.to_owned();
        let on_select = switcher.on_select_route.clone();
        let subtitle = inst
            .domain
            .clone()
            .unwrap_or_else(|| compact_route_host(inst_url));
        list = list.child(route_menu_row(
            SharedString::from(format!("right-panel-route-inst-{}", inst.id)),
            format!("panel.route-menu.instance.{}", inst.name),
            &inst.name,
            &subtitle,
            selected,
            fg,
            muted,
            accent,
            menu_highlight,
            Rc::new(move |window, cx| on_select(Some(target.clone()), window, cx)),
        ));
    }

    // 3. Active custom preview URL when not listed among Orbit instances.
    if switcher.is_preview && !matched_active_in_list {
        let host = compact_route_host(active_trimmed);
        let target = active_trimmed.to_owned();
        let on_select = switcher.on_select_route.clone();
        list = list.child(route_menu_row(
            "right-panel-route-custom-active",
            "panel.route-menu.preview",
            "preview",
            &host,
            true,
            fg,
            muted,
            warning,
            menu_highlight,
            Rc::new(move |window, cx| on_select(Some(target.clone()), window, cx)),
        ));
    }

    list = list.child(div().my(px(4.0)).h(px(1.0)).w_full().bg(divider_color));

    if switcher.is_preview {
        let on_reset = switcher.on_select_route.clone();
        list = list.child(
            h_flex()
                .id("right-panel-route-reset")
                .test_support()
                .a11y(
                    gpui_kit::Role::MenuItem,
                    "panel.route-menu.reset",
                    "Reset to default route",
                )
                .w_full()
                .min_h(px(MENU_ROW_HEIGHT_PX))
                .px(px(8.0))
                .py(px(4.0))
                .gap(px(8.0))
                .items_center()
                .rounded(px(MENU_ROW_RADIUS_PX))
                .cursor_pointer()
                .text_size(px(13.0))
                .text_color(fg)
                .hover(move |s| menu_highlight.hover_style(s))
                .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                    cx.stop_propagation();
                    on_reset(None, window, cx);
                })
                .child("Reset to default"),
        );
    }

    let on_reload = switcher.on_reload.clone();
    list = list.child(
        h_flex()
            .id("right-panel-route-reload")
            .test_support()
            .a11y(
                gpui_kit::Role::MenuItem,
                "panel.route-menu.reload",
                "Reload panel",
            )
            .w_full()
            .min_h(px(MENU_ROW_HEIGHT_PX))
            .px(px(8.0))
            .py(px(4.0))
            .gap(px(8.0))
            .items_center()
            .rounded(px(MENU_ROW_RADIUS_PX))
            .cursor_pointer()
            .text_size(px(13.0))
            .text_color(fg)
            .hover(move |s| menu_highlight.hover_style(s))
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                cx.stop_propagation();
                on_reload(window, cx);
            })
            .child("Reload panel"),
    );

    anchor = anchor.child(
        div()
            .absolute()
            .top(px(ADD_BUTTON_SIZE_PX + MENU_SIDE_OFFSET_PX))
            .right_0()
            .child(
                deferred(
                    gpui_kit::anchored()
                        .snap_to_window_with_margin(px(8.0))
                        .child(list),
                )
                .with_priority(1),
            ),
    );
    anchor
}

#[expect(
    clippy::too_many_arguments,
    reason = "renders one route switcher menu row with active state and subtitle"
)]
fn route_menu_row(
    id: impl Into<SharedString>,
    ax_id: impl Into<SharedString>,
    title: &str,
    subtitle: &str,
    selected: bool,
    fg: Hsla,
    muted: Hsla,
    dot_color: Hsla,
    highlight: crate::sidebar::thread_menu::MenuHighlight,
    on_press: Rc<dyn Fn(&mut Window, &mut App)>,
) -> impl IntoElement {
    let group: SharedString = id.into();
    let title_owned = title.to_owned();
    let subtitle_owned = subtitle.to_owned();
    h_flex()
        .id(group.clone())
        .test_support()
        .group(group.clone())
        .a11y(gpui_kit::Role::MenuItem, ax_id.into(), title_owned.clone())
        .w_full()
        .min_h(px(MENU_ROW_HEIGHT_PX))
        .px(px(8.0))
        .py(px(4.0))
        .gap(px(8.0))
        .items_center()
        .rounded(px(MENU_ROW_RADIUS_PX))
        .cursor_pointer()
        .hover(move |s| highlight.hover_style(s))
        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
            cx.stop_propagation();
            on_press(window, cx);
        })
        .child(
            div()
                .size(px(6.0))
                .flex_shrink_0()
                .rounded(px(99.0))
                .when(selected, |el| el.bg(dot_color)),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .text_size(px(13.0))
                        .line_height(px(16.0))
                        .text_color(fg)
                        .truncate()
                        .child(title_owned),
                )
                .child(
                    div()
                        .text_size(px(11.0))
                        .line_height(px(14.0))
                        .text_color(muted)
                        .group_hover(group, move |s| s.text_color(highlight.fg))
                        .truncate()
                        .child(subtitle_owned),
                ),
        )
}

#[expect(
    clippy::too_many_arguments,
    reason = "renders one right-panel header icon toggle button with accessibility metadata"
)]
fn header_icon_toggle(
    id: &'static str,
    ax_id: &'static str,
    ax_label: &'static str,
    icon_path: &'static str,
    pressed: bool,
    fg: Hsla,
    muted: Hsla,
    highlight: Hsla,
    on_press: Rc<dyn Fn(&mut Window, &mut App)>,
) -> impl IntoElement {
    let icon_color = if pressed { fg } else { muted };
    div()
        .id(id)
        .a11y_button(ax_id, ax_label)
        .aria_selected(pressed)
        .size(px(LAYOUT_BUTTON_SIZE_PX))
        .rounded(px(CONTROL_RADIUS_PX))
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .when(pressed, |el| el.bg(highlight))
        .hover(move |s| s.bg(highlight))
        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
            cx.stop_propagation();
            on_press(window, cx);
        })
        .child(superhero_icon(icon_path, HEADER_ICON_PX, icon_color))
}

pub(crate) use conn_ui::chrome::dropdown_glass_shadow;

pub(crate) fn render_add_panel_menu(
    tokens: &Tokens,
    available_tabs: &[RightPanelTab],
    addons: &[PanelAddon],
    has_project: bool,
    on_add_tab: Rc<dyn Fn(RightPanelTab, &mut Window, &mut App)>,
) -> impl IntoElement {
    // GPUI cannot blur what lies behind a popup, so use `dropdown-glass`'s own fallback for
    // that case (`@supports not (backdrop-filter)`: `var(--popover)`), not the 94% overlay.
    let overlay_bg = to_hsla(tokens.popover);
    let glass_border = to_hsla(tokens.foreground.with_alpha(0.08));
    let highlight = crate::sidebar::thread_menu::MenuHighlight::new(tokens);
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    let icon_color = muted.opacity(MENU_ICON_OPACITY);
    let shadow = dropdown_glass_shadow(tokens);

    let mut list = div()
        .id("right-panel-add-menu")
        .test_support()
        .a11y(gpui_kit::Role::Menu, "panel.add-menu", "Add panel")
        .flex()
        .flex_col()
        .min_w(px(MENU_MIN_WIDTH_PX))
        .p(px(4.0))
        .rounded(px(MENU_RADIUS_PX))
        .bg(overlay_bg)
        .border_1()
        .border_color(glass_border)
        .shadow(vec![shadow])
        .floating_surface();

    for item in panel_menu_items(available_tabs, addons, has_project) {
        let slug = item.slug();
        let PanelMenuItem {
            tab,
            label,
            icon,
            shortcut,
            available,
        } = item;
        let on_add = on_add_tab.clone();
        let group = SharedString::from(format!("right-panel-add-{label}"));
        let mut row = h_flex()
            .id(group.clone())
            .test_support()
            .group(group.clone())
            .a11y(
                gpui_kit::Role::MenuItem,
                format!("panel.add-menu.{slug}"),
                label.clone(),
            )
            .w_full()
            .min_h(px(MENU_ROW_HEIGHT_PX))
            .px(px(8.0))
            .py(px(4.0))
            .gap(px(8.0))
            .items_center()
            .rounded(px(MENU_ROW_RADIUS_PX))
            .text_size(px(TAB_FONT_SIZE_PX))
            .line_height(px(TAB_LINE_HEIGHT_PX))
            .text_color(fg)
            .child(
                superhero_icon(icon, HEADER_ICON_PX, icon_color)
                    .group_hover(group.clone(), move |s| s.text_color(highlight.fg)),
            )
            .child(div().min_w_0().truncate().child(label))
            .child(
                div()
                    .ml_auto()
                    .flex_shrink_0()
                    .text_size(px(MENU_SHORTCUT_FONT_PX))
                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                    .text_color(muted)
                    .group_hover(group.clone(), move |s| s.text_color(highlight.fg))
                    .child(shortcut),
            );
        // Browser profiles submenu is out of scope (`docs/scope.md` #17/#31): no chevron.
        row = if available {
            row.cursor_pointer()
                .hover(move |s| highlight.hover_style(s))
                .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                    cx.stop_propagation();
                    on_add(tab.clone(), window, cx);
                })
        } else {
            row.opacity(MENU_DISABLED_OPACITY)
        };
        list = list.child(row);
    }

    div()
        .absolute()
        .top(px(ADD_BUTTON_SIZE_PX + MENU_SIDE_OFFSET_PX))
        .left_0()
        .child(
            deferred(
                gpui_kit::anchored()
                    .snap_to_window_with_margin(px(8.0))
                    .child(list),
            )
            .with_priority(1),
        )
}

/// The empty right panel: Conn's `RightPanelEmptyState` (`Open a surface`), the `+` menu's rows
/// listed in the panel body. Picking one opens that surface as a tab.
pub(crate) fn render_panel_launcher(
    tokens: &Tokens,
    available_tabs: &[RightPanelTab],
    addons: &[PanelAddon],
    has_project: bool,
    on_add_tab: Rc<dyn Fn(RightPanelTab, &mut Window, &mut App)>,
) -> impl IntoElement {
    let fg = to_hsla(tokens.foreground);
    let muted = to_hsla(tokens.muted_foreground);
    // `hover:bg-accent/60`.
    let hover_bg = to_hsla(tokens.shell_highlight);

    let mut rows = div().flex().flex_col().gap(px(2.0));
    for item in panel_menu_items(available_tabs, addons, has_project) {
        let slug = item.slug();
        let on_add = on_add_tab.clone();
        let tab = item.tab;
        let label = item.label;
        let mut row = h_flex()
            .id(SharedString::from(format!("right-panel-launcher-{slug}")))
            .a11y_button(format!("panel.launcher.{slug}"), label.clone())
            .w_full()
            .h(px(LAUNCHER_ROW_HEIGHT_PX))
            .px(px(10.0))
            .gap(px(10.0))
            .items_center()
            .rounded(px(CONTROL_RADIUS_PX))
            .text_size(px(TAB_FONT_SIZE_PX))
            .line_height(px(TAB_LINE_HEIGHT_PX))
            .text_color(fg)
            .child(superhero_icon(item.icon, HEADER_ICON_PX, fg))
            .child(div().flex_1().min_w_0().truncate().child(label))
            .child(
                div()
                    .flex_shrink_0()
                    .text_size(px(MENU_SHORTCUT_FONT_PX))
                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                    .text_color(muted)
                    .child(item.shortcut),
            );
        row = if item.available {
            row.cursor_pointer()
                .hover(move |s| s.bg(hover_bg))
                .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                    cx.stop_propagation();
                    on_add(tab.clone(), window, cx);
                })
        } else {
            // `opacity-50`.
            row.opacity(0.5)
        };
        rows = rows.child(row);
    }

    div()
        .id("right-panel-launcher")
        .a11y_group("panel.launcher", "Open a surface")
        .flex()
        .flex_1()
        .min_h_0()
        .items_center()
        .justify_center()
        .px(px(24.0))
        .child(
            div()
                .w_full()
                .max_w(px(LAUNCHER_MAX_WIDTH_PX))
                .py(px(24.0))
                .child(
                    div()
                        .mb(px(12.0))
                        .text_center()
                        .text_size(px(TAB_FONT_SIZE_PX))
                        .line_height(px(TAB_LINE_HEIGHT_PX))
                        .font_weight(gpui_kit::FontWeight::MEDIUM)
                        .text_color(fg)
                        .child("Open a surface"),
                )
                .child(rows),
        )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::panels::addons::PanelAddonManifest;
    use gpui_kit::AssetSource as _;

    fn sample_addon(id: &str, name: &str, icon: Option<&str>, needs_project: bool) -> PanelAddon {
        PanelAddon {
            manifest: PanelAddonManifest {
                id: id.to_owned(),
                name: name.to_owned(),
                icon: icon.map(str::to_owned),
                needs_project,
                entry: Some("dist/index.html".to_owned()),
                url: None,
                preview_url: None,
                orbit_project: None,
                dev_url: None,
                capabilities: Vec::new(),
                tools: Vec::new(),
            },
            root_dir: Some(PathBuf::from("/tmp/panel-addon")),
            entry_rel_path: Some("dist/index.html".to_owned()),
            synced: false,
            bundled: false,
        }
    }

    #[test]
    fn add_menu_matches_conn_order_and_shortcuts() {
        let rows: Vec<(&str, &str)> = RightPanelTab::MENU_ORDER
            .iter()
            .map(|t| (panel_tab_label(t, &[]), t.menu_shortcut()))
            .collect();
        assert_eq!(
            rows,
            vec![
                ("Browser", "B"),
                ("API", "R"),
                ("Database", "Q"),
                ("MCP", "I"),
                ("Tasks", "K"),
                ("Terminal", "T"),
                ("Files", "F"),
                ("Diff", "D"),
                ("Pull request", "P"),
                ("Linked items", "L"),
                ("Device", "M"),
            ]
        );
        assert_eq!(
            RightPanelTab::from_menu_shortcut("q"),
            Some(RightPanelTab::Database)
        );
    }

    #[test]
    fn menu_and_launcher_share_one_item_list() {
        let items = panel_menu_items(&[RightPanelTab::Browser, RightPanelTab::Tasks], &[], true);
        let order: Vec<RightPanelTab> = items.iter().map(|item| item.tab.clone()).collect();
        let expected: Vec<RightPanelTab> = RightPanelTab::MENU_ORDER
            .into_iter()
            .filter(crate::panels::is_tab_enabled)
            .collect();
        assert_eq!(order, expected);
        let available: Vec<&str> = items
            .iter()
            .filter(|item| item.available)
            .map(|item| item.label.as_str())
            .collect();
        assert_eq!(available, ["Browser", "Tasks"]);
        let pull_request = items
            .iter()
            .find(|item| item.tab == RightPanelTab::PullRequest)
            .expect("pull request item");
        assert_eq!(pull_request.slug(), "pull-request");
        assert_eq!(
            items[0].icon,
            panel_tab_icon_path(&RightPanelTab::Browser, &[])
        );
    }

    #[test]
    fn menu_leaves_out_only_files_without_a_project() {
        let all = RightPanelTab::MENU_ORDER;
        let labels = |has_project| -> Vec<String> {
            panel_menu_items(&all, &[], has_project)
                .into_iter()
                .map(|item| item.label)
                .collect()
        };
        let with = labels(true);
        let without = labels(false);
        let project_gated = ["Files"];
        for label in project_gated {
            assert!(with.iter().any(|l| l == label), "{label}");
            assert!(!without.iter().any(|l| l == label), "{label}");
        }
        // MCP and API work in every thread (Nick, 2026-11-30).
        let everywhere: &[&str] = &[
            #[cfg(feature = "panel-mcp")]
            "MCP",
            #[cfg(feature = "panel-api")]
            "API",
        ];
        for &label in everywhere {
            assert!(without.iter().any(|l| l == label), "{label}");
        }
        #[cfg(feature = "panel-database")]
        assert!(without.iter().any(|l| l == "Database"));
        assert_eq!(without.len(), with.len() - project_gated.len());
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn the_api_dev_url_keeps_one_api_client_row_in_and_out_of_a_project() {
        let _api_url =
            super::super::web_panel::set_test_api_panel_url(Some("http://127.0.0.1:5181".into()));
        let addons = vec![sample_addon("api-addon", "API Client", Some("plug"), false)];
        for has_project in [true, false] {
            let items = panel_menu_items(&RightPanelTab::MENU_ORDER, &addons, has_project);
            let api_rows: Vec<_> = items
                .iter()
                .filter(|item| item.tab == RightPanelTab::Api || item.label.starts_with("API"))
                .collect();
            assert_eq!(api_rows.len(), 1, "has_project={has_project}");
            assert_eq!(api_rows[0].tab, RightPanelTab::Addon("api-addon".into()));
            assert_eq!(api_rows[0].shortcut, RightPanelTab::Api.menu_shortcut());
        }
    }

    #[test]
    fn menu_includes_addons_and_filters_needs_project_addons() {
        let addons = vec![
            sample_addon("api-addon", "API Client", Some("plug"), false),
            sample_addon("repo-tools", "Repo Tools", Some("code"), true),
        ];
        let mut available: Vec<RightPanelTab> = RightPanelTab::MENU_ORDER.into_iter().collect();
        available.push(RightPanelTab::Addon("api-addon".to_owned()));
        available.push(RightPanelTab::Addon("repo-tools".to_owned()));

        let with_project = panel_menu_items(&available, &addons, true);
        let api_row = with_project
            .iter()
            .find(|item| item.tab == RightPanelTab::Addon("api-addon".to_owned()))
            .expect("api-addon should appear when project is open");
        assert_eq!(api_row.label, "API Client");
        assert_eq!(api_row.icon, "superhero/plug.svg");
        assert_eq!(api_row.slug(), "addon.api-addon");
        assert!(api_row.available);
        #[cfg(feature = "panel-api")]
        {
            // The API Client takes the native API row's slot and shortcut: one API row.
            assert_eq!(api_row.shortcut, "R");
            assert!(!with_project.iter().any(|i| i.tab == RightPanelTab::Api));
            let api_rows = with_project.iter().filter(|i| i.label.starts_with("API"));
            assert_eq!(api_rows.count(), 1);
        }

        let repo_row = with_project
            .iter()
            .find(|item| item.tab == RightPanelTab::Addon("repo-tools".to_owned()))
            .expect("repo-tools should appear when project is open");
        assert_eq!(repo_row.label, "Repo Tools");
        assert_eq!(repo_row.icon, "superhero/code.svg");

        let without_project = panel_menu_items(&available, &addons, false);
        assert!(
            without_project
                .iter()
                .any(|item| item.tab == RightPanelTab::Addon("api-addon".to_owned())),
            "needsProject=false add-on stays offered without a project"
        );
        assert!(
            !without_project
                .iter()
                .any(|item| item.tab == RightPanelTab::Addon("repo-tools".to_owned())),
            "needsProject=true add-on is hidden without a project"
        );
    }

    #[test]
    fn header_superhero_icons_exist_in_embedded_assets() {
        let assets = crate::superhero::AppAssets;
        let mut paths: Vec<&str> = RightPanelTab::MENU_ORDER
            .iter()
            .map(|t| panel_tab_icon_path(t, &[]))
            .collect();
        paths.extend([
            "superhero/chevron-right.svg",
            "superhero/add.svg",
            "superhero/close.svg",
            "superhero/maximize.svg",
            "superhero/minimize.svg",
            "superhero/panel-bottom.svg",
            "superhero/sidebar-right.svg",
        ]);
        for path in paths {
            let loaded = assets.load(path).expect("asset load should not fail");
            assert!(
                loaded.is_some(),
                "header superheroicon `{path}` must exist in embedded assets"
            );
        }
    }
}
