//! UI chrome icons for the Conn window shell (superheroicons 16/solid).
//!
//! Every icon resolves through [`AppAssets`] to a 16/solid
//! superheroicons SVG (`assets/icons/superhero/16/solid/`):
//! - `IconName::*` via gpui-kit's `Icon` component (mapped by `manifest.json`).
//! - Direct superhero concept paths (`superhero/<concept>.svg`) via [`concept`].
//!
//! Standard sizes match Conn (`apps/web`):
//! - `16px` (`size-4`) for chrome buttons, rail icons, and header actions.
//! - `14px` (`size-3.5`) for compact inline provider and status indicators.
//! - `12px` (`size-3`) for disclosure carets.

use std::sync::{Arc, LazyLock};

use conn_state::RightPanelTab;
use gpui_kit::assets::IconName;
use gpui_kit::component::Icon;
use gpui_kit::{
    AnyElement, Hsla, ImageSource, IntoElement as _, ObjectFit, RenderImage, Styled as _,
    StyledImage as _, Svg, img, px, svg,
};

/// Pre-decoded Antigravity brand mark (`assets/icons/brand/antigravity.png`) as a GPUI
/// [`RenderImage`] so it paints synchronously on the first frame across thread cards, the
/// composer, and the model picker.
static ANTIGRAVITY_BRAND_IMAGE: LazyLock<Option<Arc<RenderImage>>> = LazyLock::new(|| {
    let bytes = include_bytes!("../assets/icons/brand/antigravity.png");
    let mut rgba = image::load_from_memory(bytes).ok()?.to_rgba8();
    // GPUI `RenderImage` expects BGRA channel order inside `RgbaImage`.
    for pixel in rgba.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(rgba)])))
});

/// Pre-decoded Vault app icon (`assets/icons/brand/vault.png`), shown beside Vault databases.
static VAULT_BRAND_IMAGE: LazyLock<Option<Arc<RenderImage>>> = LazyLock::new(|| {
    let bytes = include_bytes!("../assets/icons/brand/vault.png");
    let mut rgba = image::load_from_memory(bytes).ok()?.to_rgba8();
    for pixel in rgba.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(rgba)])))
});

/// The Vault app icon at `size_px`, or `None` if the bundled image cannot be decoded.
#[must_use]
pub fn vault_mark(size_px: f32) -> Option<AnyElement> {
    let logo = VAULT_BRAND_IMAGE.as_ref()?;
    Some(
        img(ImageSource::Render(Arc::clone(logo)))
            .size(px(size_px))
            .object_fit(ObjectFit::Contain)
            .flex_none()
            .into_any_element(),
    )
}

/// Standard chrome icon size (`size-4` = 16px).
pub const CHROME_ICON_PX: f32 = 16.0;
/// Disclosure chevron / tree caret size (`size-3` = 12px).
pub const CARET_ICON_PX: f32 = 12.0;

/// Superhero concept path for `SquareMenu` (thread details / notes button in `ChatHeader`).
pub const PANEL_MENU: &str = "superhero/panel-menu.svg";
/// Superhero concept path for `PanelBottom` (terminal drawer toggle in `PanelLayoutControls`).
pub const PANEL_BOTTOM: &str = "superhero/panel-bottom.svg";
/// Superhero concept path for `PanelRight` (right panel toggle in `PanelLayoutControls`).
pub const SIDEBAR_RIGHT: &str = "superhero/sidebar-right.svg";
/// Superhero concept path for `GitPullRequestArrow` (Pull Requests button in `WorkspaceRail`).
pub const PULL_REQUEST: &str = "superhero/pull-request.svg";

/// Creates a 16px chrome icon tinted with `color`.
#[must_use]
pub fn chrome(name: IconName, color: Hsla) -> Icon {
    sized(name, CHROME_ICON_PX, color)
}

/// Creates an icon at an explicit pixel size tinted with `color`.
#[must_use]
pub fn sized(name: IconName, size_px: f32, color: Hsla) -> Icon {
    Icon::new(name).size(px(size_px)).text_color(color)
}

/// Renders a superheroicons 16/solid SVG tinted with `color`.
#[must_use]
pub fn superhero_icon(path: &'static str, size_px: f32, color: Hsla) -> Svg {
    concept(path, size_px, color)
}

/// Renders a superheroicons SVG concept path (`"superhero/<concept>.svg"`) at
/// `size_px` tinted with `color`.
#[must_use]
pub fn concept(path: &'static str, size_px: f32, color: Hsla) -> Svg {
    svg()
        .path(path)
        .size(px(size_px))
        .text_color(color)
        .flex_none()
}

/// Maps a Conn Lucide project-icon name (from `ProjectProjectIcon::Lucide.name`)
/// to its superheroicons 16/solid concept path (`manifest.json`).
#[must_use]
pub fn project_lucide_concept(name: &str) -> &'static str {
    match name.to_ascii_lowercase().as_str() {
        "lightbulb" | "idea" => "superhero/idea.svg",
        "code" | "code-2" => "superhero/code.svg",
        "terminal" => "superhero/terminal.svg",
        "rocket" => "superhero/rocket.svg",
        "server" => "superhero/server.svg",
        "database" => "superhero/database.svg",
        "smartphone" => "superhero/phone.svg",
        "globe" => "superhero/globe.svg",
        "book" | "book-open" => "superhero/book.svg",
        "flask-conical" | "flask" => "superhero/tests.svg",
        "palette" => "superhero/theme.svg",
        "users" => "superhero/users.svg",
        "building" => "superhero/building.svg",
        "house" | "home" => "superhero/home.svg",
        "star" => "superhero/star.svg",
        "heart" => "superhero/heart.svg",
        "zap" => "superhero/fast.svg",
        "coffee" => "superhero/coffee.svg",
        "briefcase" => "superhero/briefcase.svg",
        "folder-code" => "superhero/folder-code.svg",
        "folder-git" | "folder-git-2" => "superhero/folder-git.svg",
        _ => "superhero/folder.svg",
    }
}

/// Creates a 12px disclosure caret tinted with `color`.
#[must_use]
pub fn caret(expanded: bool, color: Hsla) -> Icon {
    let name = if expanded {
        IconName::ChevronDown
    } else {
        IconName::ChevronRight
    };
    sized(name, CARET_ICON_PX, color)
}

/// Returns the icon for a right-panel tab.
#[must_use]
pub fn right_panel_tab_icon(tab: &RightPanelTab) -> IconName {
    match tab {
        RightPanelTab::Files => IconName::Folder,
        RightPanelTab::Diff => IconName::GitPullRequest,
        RightPanelTab::Terminal => IconName::Terminal,
        RightPanelTab::Browser => IconName::Globe,
        RightPanelTab::Api => IconName::Globe,
        RightPanelTab::Database => IconName::Database,
        RightPanelTab::Mcp => IconName::Plug,
        RightPanelTab::Tasks => IconName::Check,
        RightPanelTab::PullRequest | RightPanelTab::PullRequests => IconName::GitPullRequest,
        RightPanelTab::LinkedItems => IconName::ExternalLink,
        RightPanelTab::Device => IconName::Smartphone,
        RightPanelTab::File => IconName::File,
        RightPanelTab::Addon(_) => IconName::Plug,
    }
}

/// A provider brand that has a mark of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderBrand {
    Claude,
    Antigravity,
    OpenAi,
    Grok,
}

impl ProviderBrand {
    /// The brand's name, for an accessibility label.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Antigravity => "Antigravity",
            Self::OpenAi => "OpenAI",
            Self::Grok => "Grok",
        }
    }
}

/// The brand a provider id (driver or instance id such as `claudeAgent`, `codex`, `antigravity`)
/// or a model slug names, or `None` when it names none Conn has a mark for.
#[must_use]
pub fn provider_brand(provider: &str) -> Option<ProviderBrand> {
    let lower = provider.to_ascii_lowercase();
    if lower.contains("antigravity") || lower.contains("gemini") {
        Some(ProviderBrand::Antigravity)
    } else if lower.contains("claude")
        || lower.contains("anthropic")
        || lower.contains("haiku")
        || lower.contains("sonnet")
        || lower.contains("opus")
    {
        Some(ProviderBrand::Claude)
    } else if lower.contains("codex") || lower.contains("openai") || lower.contains("gpt") {
        Some(ProviderBrand::OpenAi)
    } else if lower.contains("grok") {
        Some(ProviderBrand::Grok)
    } else {
        None
    }
}

/// The brand mark Conn shows for a provider (driver or instance id such as `claudeAgent`,
/// `codex`, `antigravity`): the Claude starburst in Claude orange, the Antigravity mark, the
/// OpenAI knot in `fallback` color, else a generic superheroicons agent glyph.
#[must_use]
pub fn provider_mark(provider: &str, size_px: f32, fallback: Hsla) -> AnyElement {
    let brand = provider_brand(provider);
    if brand == Some(ProviderBrand::Antigravity)
        && let Some(logo) = ANTIGRAVITY_BRAND_IMAGE.as_ref()
    {
        return img(ImageSource::Render(Arc::clone(logo)))
            .size(px(size_px))
            .object_fit(ObjectFit::Contain)
            .flex_none()
            .into_any_element();
    }
    let (path, color): (&'static str, Hsla) = match brand {
        Some(ProviderBrand::Claude) => (
            "brand/claude.svg",
            crate::theme::hsla(conn_theme::CLAUDE_BRAND),
        ),
        Some(ProviderBrand::OpenAi) => ("brand/openai.svg", fallback),
        Some(ProviderBrand::Grok) => ("brand/grok.svg", fallback),
        Some(ProviderBrand::Antigravity) | None => ("superhero/agent.svg", fallback),
    };
    svg()
        .path(path)
        .size(px(size_px))
        .text_color(color)
        .flex_none()
        .into_any_element()
}
