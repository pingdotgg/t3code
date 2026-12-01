//! Files right-panel surfaces, as Conn's `FileBrowserPanel` and `FilePreviewPanel`: the Files
//! tab is one full-width Pierre-themed lazy tree (`projects.listEntries`) under a soft search
//! field and `ToolbarGroup`; a file opens as its own tab showing a selectable syntax-highlighted
//! read-only preview (`projects.readFile`) under a breadcrumb subheader.

mod definition;
pub mod editor_settings;
mod file_kind;
pub mod file_path;
#[cfg(feature = "zed-files")]
mod navigation;
mod navigator;
mod tree;
mod view_prefs;
#[cfg(feature = "zed-files")]
pub mod zed_preview;

use conn_ui::a11y::ConnA11yExt as _;
use std::fmt;
use std::rc::Rc;

use conn_client::Connection;
use conn_contract::rpc::projects::{list_entries, read_file, search_entries};
use conn_contract::{
    ProjectEntryKind, ProjectListEntriesInput, ProjectReadFileInput, ProjectSearchEntriesInput,
};
use conn_theme::Tokens;
use gpui_kit::TestSupportExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::{
    Animation, AnimationExt as _, App, ClipboardItem, Context, Entity, InteractiveElement,
    IntoElement, MouseButton, MouseDownEvent, ParentElement, Pixels, Point, Render, SharedString,
    Styled, Subscription, Task, Transformation, Window, anchored, deferred, div, percentage, px,
};
use gpui_kit::{Image, ImageFormat, ImageSource, ObjectFit, RenderImage, img};
use std::sync::Arc;

use self::file_kind::PreviewKind;
use self::file_path::Crumb;
use self::tree::FileTreeState;
use conn_contract::source::{SourceLines, SourceSelection};
use conn_ui::chrome::{ConnTooltipExt as _, FloatingSurfaceExt as _};
use conn_ui::color::to_hsla;
use conn_ui::editors::EditorTarget;
use conn_ui::file_icons;
use conn_ui::icons::superhero_icon;
use gpui_kit::component::input::{
    Editor, EditorState, RangeDecoration, RangeDecorationStyle, RopeExt as _,
};

/// Space above the first source line in the preview.
const PREVIEW_TOP_PAD_PX: f32 = 12.0;
/// What the preview says when a linked file is not on the thread's machine.
const FILE_NOT_FOUND: &str = "This file does not exist.";
/// Width of the fade at a breadcrumb trail edge that has more crumbs beyond it.
const CRUMB_FADE_PX: f32 = 14.0;
const TREE_ROW_HEIGHT_PX: f32 = 28.0;
const TREE_LABEL_GAP_PX: f32 = 5.0;
/// Corner radius of the Files tree hover and selection highlight.
const TREE_ROW_RADIUS_PX: f32 = 5.0;
/// Standard panel UI text size (`text-ui`: 13px / 20px).
const UI_TEXT_PX: f32 = 13.0;
const UI_LINE_HEIGHT_PX: f32 = 20.0;
const FILE_TEXT_INSET_PX: f32 = 12.0;
const CRUMB_PAD_PX: f32 = 2.0;
/// Breadcrumb text size.
const BREADCRUMB_TEXT_PX: f32 = 13.0;
/// Shared search and path toolbar padding.
const TOOLBAR_PAD_PX: f32 = 8.0;
const TOOLBAR_HEIGHT_PX: f32 = 32.0;
const TOOLBAR_INNER_PAD_PX: f32 = 3.0;
const TOOLBAR_BTN_SIZE_PX: f32 = 25.0;
/// Inset of the breadcrumb trail on the panel, which has no path pill around it.
const PATH_INSET_PX: f32 = 4.0;
/// Left padding of a tree status line: where a top-level row's name starts
/// (indent 8 + 16px icon slot + 5px gap).
const TREE_STATUS_INDENT_PX: f32 = 8.0 + 16.0 + TREE_LABEL_GAP_PX;

#[derive(Clone, Debug)]
enum PreviewState {
    Empty,
    Loading(String),
    Loaded {
        path: String,
        raw_contents: String,
        truncated: bool,
    },
    Error {
        path: String,
        message: String,
    },
    /// An image the server sent as bytes, decoded by the panel. The panel frees its pixels and
    /// window texture when the preview changes or the panel closes.
    Image {
        path: String,
        image: Arc<RenderImage>,
    },
    /// A file the Browser panel shows (a PDF): nothing is read here.
    Document {
        path: String,
    },
}

impl PreviewState {
    fn path(&self) -> Option<&str> {
        match self {
            Self::Empty => None,
            Self::Loading(path)
            | Self::Loaded { path, .. }
            | Self::Error { path, .. }
            | Self::Image { path, .. }
            | Self::Document { path } => Some(path),
        }
    }

    fn has_content(&self) -> bool {
        matches!(
            self,
            Self::Loaded { .. } | Self::Image { .. } | Self::Document { .. }
        )
    }
}

/// What the Files surfaces ask of the right panel.
#[derive(Clone, Debug)]
pub enum FilesEvent {
    DisplayedFileChanged,
    /// A file row was clicked: open the file as its own tab.
    OpenFile(String),
    /// A folder crumb was clicked: show the Files tree with that folder expanded and selected.
    RevealFolder,
    /// "Add to chat": put this mention at the end of the composer's draft.
    AddToChat(String),
    /// The Browser panel should show this URL (an HTML or PDF file's signed address).
    OpenInBrowser(String),
    Attach(SourceSelection),
    Definition(conn_contract::source::SourceLocation),
}

impl gpui_kit::EventEmitter<FilesEvent> for FilesPanel {}

/// A breadcrumb's folder menu: what the folder holds, one level at a time.
#[derive(Clone, Debug)]
struct CrumbMenu {
    /// The crumb's own folder: the menu cannot go back above it.
    root: String,
    /// The folder now listed.
    directory: String,
    position: Point<Pixels>,
    load: MenuLoad,
}

/// A file or folder's context menu (`showEntryContextMenu`), and the preview's `Open in` menu.
#[derive(Clone, Debug)]
struct RowMenu {
    path: String,
    position: Point<Pixels>,
}

/// The chip that follows the pointer while a row is dragged toward the composer.
struct MentionDragPreview {
    label: String,
    fg: gpui_kit::Hsla,
    bg: gpui_kit::Hsla,
}

impl Render for MentionDragPreview {
    fn render(&mut self, _: &mut Window, _: &mut Context<'_, Self>) -> impl IntoElement {
        div()
            .px(px(8.0))
            .py(px(3.0))
            .rounded(px(6.0))
            .bg(self.bg)
            .text_color(self.fg)
            .text_size(px(UI_TEXT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX))
            .child(self.label.clone())
    }
}

/// What a row of that menu does.
#[derive(Clone, Copy, Debug)]
enum RowAction {
    Open,
    Reveal,
    OpenWith(EditorTarget),
    CopyRelativePath,
    CopyFullPath,
    CopyMention,
    AddToChat,
}

#[derive(Clone, Debug)]
enum MenuLoad {
    Loading,
    Ready(Vec<conn_contract::ProjectEntry>),
    Failed,
}

/// Draws a Markdown file's rendered preview from `(element id, source, tokens)`. `conn-app`
/// passes the chat's Markdown renderer, so this crate does not depend on the chat.
pub type MarkdownRenderer = Rc<dyn Fn(&str, &str, &Tokens) -> gpui_kit::AnyElement>;

/// Files explorer and read-only source preview panel.
pub struct FilesPanel {
    /// True while this entity draws a file tab (the preview), false for the Files tree.
    showing_preview: bool,
    tokens: Tokens,
    /// Renders Markdown previews; without one a Markdown file shows its source.
    markdown: Option<MarkdownRenderer>,
    connection: Option<Connection>,
    workspace_root: Option<String>,
    thread: Option<String>,
    tree: FileTreeState,
    tree_error: Option<String>,
    preview: PreviewState,
    recent_text: std::collections::VecDeque<PreviewState>,
    pending_path: Option<String>,
    loading_hint: bool,
    /// Markdown preview and word wrap: global, saved to `prefs_path`.
    prefs: view_prefs::ViewPrefs,
    prefs_path: Option<std::path::PathBuf>,
    /// The Copy button shows a check for a moment after it copies (`useCopyToClipboard`).
    copied: bool,
    _copied_reset: Option<Task<()>>,
    editor: Option<Entity<EditorState>>,
    #[cfg(feature = "zed-files")]
    zed: Option<Entity<zed_editor::Editor>>,
    #[cfg(feature = "zed-files")]
    definition_press: Option<Point<Pixels>>,
    #[cfg(feature = "zed-files")]
    definition_lookup: Option<navigation::Lookup>,
    #[cfg(feature = "zed-files")]
    php_preparation: Option<Task<()>>,
    #[cfg(feature = "zed-files")]
    definition_file: Option<conn_contract::ProjectReadFileResult>,
    editor_subscription: Option<Subscription>,
    highlight: Option<gpui_kit::component::input::RangeDecorationCollection>,
    reveal: Option<PendingReveal>,
    range_error: Option<String>,
    search_input: Entity<InputState>,
    _subscriptions: Vec<Subscription>,
    context_generation: u64,
    preview_generation: u64,
    crumb_menu: Option<CrumbMenu>,
    menu_generation: u64,
    /// The thread whose workspace the files belong to: the server signs file addresses per thread.
    row_menu: Option<RowMenu>,
    /// The breadcrumb trail's sideways scroll, and the path it was last scrolled to the end for.
    crumb_scroll: gpui_kit::ScrollHandle,
    crumbs_scrolled_for: std::cell::RefCell<Option<String>>,
    /// The preview's scroll, so an opened line can be brought to the middle.
    preview_scroll: gpui_kit::ScrollHandle,
    /// A line to reveal once the file has loaded, and the line now flashing.
    pending_reveal: Option<usize>,
    revealed_line: Option<usize>,
    _reveal_flash: Option<Task<()>>,
    /// Only the newest search request may replace the visible results.
    search_generation: u64,
    search_pending: bool,
    search_error: Option<String>,
    thread_id: Option<String>,
    /// The open file shows its rendered view (Markdown or table) instead of its source.
    render_preview: bool,
}

struct PendingReveal {
    lines: SourceLines,
    excerpt: Option<String>,
    done: tokio::sync::oneshot::Sender<Result<(), String>>,
}

impl fmt::Debug for FilesPanel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FilesPanel")
            .field("workspace_root", &self.workspace_root)
            .field("selected_path", &self.tree.selected())
            .finish_non_exhaustive()
    }
}

impl FilesPanel {
    pub fn new(
        tokens: Tokens,
        connection: Option<Connection>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let search_input = cx.new(|cx| InputState::new(window, cx).placeholder("Search files"));
        let sub = cx.subscribe(&search_input, |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let query = input.read(cx).value().to_string();
                this.tree.set_query(query);
                this.schedule_search(cx);
                cx.notify();
            }
        });
        let prefs_path = view_prefs::ViewPrefs::path();
        // A closed panel frees the image it showed.
        cx.on_release(|this: &mut Self, cx| {
            let preview = std::mem::replace(&mut this.preview, PreviewState::Empty);
            release_preview_image(preview, cx);
        })
        .detach();
        Self {
            showing_preview: false,
            prefs: view_prefs::ViewPrefs::load(prefs_path.as_deref()),
            prefs_path,
            tokens,
            markdown: None,
            connection,
            workspace_root: None,
            thread: None,
            tree: FileTreeState::default(),
            tree_error: None,
            preview: PreviewState::Empty,
            recent_text: Default::default(),
            pending_path: None,
            loading_hint: false,
            copied: false,
            _copied_reset: None,
            editor: None,
            #[cfg(feature = "zed-files")]
            zed: None,
            #[cfg(feature = "zed-files")]
            definition_press: None,
            #[cfg(feature = "zed-files")]
            definition_lookup: None,
            #[cfg(feature = "zed-files")]
            php_preparation: None,
            #[cfg(feature = "zed-files")]
            definition_file: None,
            highlight: None,
            editor_subscription: None,
            reveal: None,
            range_error: None,
            search_input,
            _subscriptions: vec![sub],
            context_generation: 0,
            preview_generation: 0,
            crumb_menu: None,
            menu_generation: 0,
            row_menu: None,
            crumb_scroll: gpui_kit::ScrollHandle::new(),
            crumbs_scrolled_for: std::cell::RefCell::new(None),
            preview_scroll: gpui_kit::ScrollHandle::new(),
            pending_reveal: None,
            revealed_line: None,
            _reveal_flash: None,
            search_generation: 0,
            search_pending: false,
            search_error: None,
            thread_id: None,
            render_preview: false,
        }
    }

    /// Sets the thread whose files are shown (file addresses are signed per thread).
    pub fn set_signing_thread(&mut self, thread_id: Option<String>) {
        self.thread_id = thread_id;
    }

    pub fn set_connection(&mut self, connection: Option<Connection>, cx: &mut Context<'_, Self>) {
        self.connection = connection;
        self.context_generation = self.context_generation.wrapping_add(1);
        self.tree.clear();
        self.tree_error = None;
        self.reset_preview(cx);
        cx.notify();
    }

    /// The connection the panel reads files over.
    pub fn connection(&self) -> Option<&Connection> {
        self.connection.as_ref()
    }

    /// Test helper: the error the preview shows, with its path.
    #[doc(hidden)]
    pub fn preview_error_for_test(&self) -> Option<(String, String)> {
        match &self.preview {
            PreviewState::Error { path, message } => Some((path.clone(), message.clone())),
            _ => None,
        }
    }

    /// Test helper: shows `directories` (each folder's entries) under `root`, with the
    /// `expanded` folders open and `selected` chosen.
    #[doc(hidden)]
    pub fn set_tree_for_test(
        &mut self,
        root: &str,
        directories: Vec<(&str, Vec<conn_contract::ProjectEntry>)>,
        expanded: &[&str],
        selected: Option<&str>,
    ) {
        self.workspace_root = Some(root.into());
        for (directory, entries) in directories {
            self.tree.set_directory_entries(directory, entries);
        }
        for directory in expanded {
            self.tree.expand(directory);
        }
        self.tree.select(selected.map(str::to_owned));
    }

    /// Test helper: shows `path` loaded with `contents`, its breadcrumb menu open at `position`
    /// listing `entries` of the root folder.
    #[doc(hidden)]
    pub fn show_crumb_menu_for_test(
        &mut self,
        path: &str,
        contents: &str,
        entries: Vec<conn_contract::ProjectEntry>,
        position: Point<Pixels>,
    ) {
        self.showing_preview = true;
        self.preview = PreviewState::Loaded {
            path: path.into(),
            raw_contents: contents.into(),
            truncated: false,
        };
        self.crumb_menu = Some(CrumbMenu {
            root: String::new(),
            directory: String::new(),
            position,
            load: MenuLoad::Ready(entries),
        });
    }

    pub fn set_thread(&mut self, thread: Option<String>, cx: &mut Context<'_, Self>) {
        self.thread = thread;
        self.reset_preview(cx);
    }

    pub fn is_showing(&self, thread: &str, path: &str) -> bool {
        self.showing_preview
            && self.thread.as_deref() == Some(thread)
            && matches!(&self.preview,PreviewState::Loaded{path:current,..} if current==path)
    }

    pub fn definition_error(&mut self, message: String, cx: &mut Context<'_, Self>) {
        self.range_error = Some(message);
        cx.notify();
    }

    pub fn reset_preview(&mut self, cx: &mut Context<'_, Self>) {
        self.preview_generation = self.preview_generation.wrapping_add(1);
        let previous = std::mem::replace(&mut self.preview, PreviewState::Empty);
        release_preview_image(previous, cx);
        self.recent_text.clear();
        self.pending_path = None;
        self.editor = None;
        #[cfg(feature = "zed-files")]
        {
            self.zed = None;
            self.definition_file = None;
            self.php_preparation = None;
            self.definition_lookup = None;
            self.definition_press = None;
        }
        self.editor_subscription = None;
        self.highlight = None;
        self.reveal = None;
        self.range_error = None;
        cx.notify();
    }

    pub fn cancel_reveal(&mut self) {
        self.reveal = None;
        #[cfg(feature = "zed-files")]
        {
            self.definition_lookup = None;
            self.definition_file = None;
        }
    }

    /// Sets how Markdown previews are drawn.
    pub fn set_markdown_renderer(&mut self, renderer: MarkdownRenderer) {
        self.markdown = Some(renderer);
    }

    pub fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        self.tokens = tokens;
        cx.notify();
    }

    pub fn set_workspace_root(
        &mut self,
        workspace_root: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.workspace_root == workspace_root {
            return;
        }
        self.workspace_root = workspace_root;
        self.context_generation = self.context_generation.wrapping_add(1);
        self.tree.clear();
        self.tree_error = None;
        self.reset_preview(cx);
        if self.workspace_root.is_some() {
            self.load_directory(String::new(), cx);
        }
        cx.notify();
    }

    /// Searches the workspace for the query on the server after a short pause
    /// (`useProjectPathSearch`: 120 ms debounce, 256 characters, 200 matches).
    fn schedule_search(&mut self, cx: &mut Context<'_, Self>) {
        self.search_generation = self.search_generation.wrapping_add(1);
        let generation = self.search_generation;
        let query: String = self.tree.query().trim().chars().take(256).collect();
        self.search_error = None;
        if query.is_empty() {
            self.tree.clear_search();
            self.search_pending = false;
            return;
        }
        let (Some(conn), Some(cwd)) = (self.connection.clone(), self.workspace_root.clone()) else {
            self.search_pending = false;
            return;
        };
        self.search_pending = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(120))
                .await;
            let current = this
                .update(cx, |panel, _| panel.search_generation == generation)
                .unwrap_or(false);
            if !current {
                return;
            }
            let payload = ProjectSearchEntriesInput {
                cwd,
                query,
                limit: 200,
                kind: None,
                image_only: None,
            };
            let res = conn
                .call::<search_entries::Payload, search_entries::Success>(
                    "projects.searchEntries",
                    &payload,
                )
                .await;
            let _ = this.update(cx, |panel, cx| {
                if panel.search_generation != generation {
                    return;
                }
                panel.search_pending = false;
                match res {
                    Ok(result) => {
                        panel.tree.set_search_results(&result.entries);
                    }
                    Err(err) => {
                        panel.tree.clear_search();
                        panel.search_error = Some(err.to_string());
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// Shows the Copy button's check for 1.2 seconds (`useCopyToClipboard`'s `timeout`).
    fn show_copied(&mut self, cx: &mut Context<'_, Self>) {
        self.copied = true;
        self._copied_reset = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(1_200))
                .await;
            let _ = this.update(cx, |panel, cx| {
                panel.copied = false;
                cx.notify();
            });
        }));
        cx.notify();
    }

    /// The project's name for the root crumb: the workspace folder's name.
    fn project_name(&self) -> String {
        self.workspace_root
            .as_deref()
            .and_then(|root| root.trim_end_matches('/').rsplit('/').next())
            .filter(|name| !name.is_empty())
            .unwrap_or("Project")
            .to_owned()
    }

    /// Shows the Files tree with `folder` expanded and selected (a folder crumb was clicked).
    pub fn reveal_folder(&mut self, folder: String, cx: &mut Context<'_, Self>) {
        self.crumb_menu = None;
        for directory in self.tree.reveal_folder(&folder) {
            self.load_directory(directory, cx);
        }
        cx.emit(FilesEvent::RevealFolder);
        cx.notify();
    }

    /// Opens the folder menu of the crumb whose folder is `root`, at `position`.
    fn open_crumb_menu(
        &mut self,
        root: String,
        position: Point<Pixels>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.crumb_menu.as_ref().is_some_and(|m| m.root == root) {
            self.crumb_menu = None;
            cx.notify();
            return;
        }
        self.crumb_menu = Some(CrumbMenu {
            root: root.clone(),
            directory: root.clone(),
            position,
            load: MenuLoad::Loading,
        });
        self.load_crumb_menu(root, cx);
    }

    /// Lists `directory` in the open crumb menu (`projects.listEntries`).
    fn load_crumb_menu(&mut self, directory: String, cx: &mut Context<'_, Self>) {
        let (Some(conn), Some(cwd)) = (self.connection.clone(), self.workspace_root.clone()) else {
            if let Some(menu) = &mut self.crumb_menu {
                menu.load = MenuLoad::Failed;
            }
            cx.notify();
            return;
        };
        if let Some(menu) = &mut self.crumb_menu {
            menu.directory = directory.clone();
            menu.load = MenuLoad::Loading;
        }
        self.menu_generation = self.menu_generation.wrapping_add(1);
        let generation = self.menu_generation;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let payload = ProjectListEntriesInput {
                cwd,
                directory_path: Some(directory.clone()),
            };
            let res = conn
                .call::<list_entries::Payload, list_entries::Success>(
                    "projects.listEntries",
                    &payload,
                )
                .await;
            let _ = this.update(cx, |panel, cx| {
                if panel.menu_generation != generation {
                    return;
                }
                if let Some(menu) = &mut panel.crumb_menu {
                    menu.load = match res {
                        Ok(result) => MenuLoad::Ready(result.entries),
                        Err(_) => MenuLoad::Failed,
                    };
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn refresh_files(&mut self, cx: &mut Context<'_, Self>) {
        if self.workspace_root.is_none() {
            return;
        }
        let expanded = self.tree.expanded_directories();
        if !self.tree.query().trim().is_empty() {
            self.schedule_search(cx);
        }
        self.load_directory(String::new(), cx);
        for dir in expanded {
            self.load_directory(dir, cx);
        }
        if let PreviewState::Loaded { path, .. } = &self.preview {
            let path = path.clone();
            self.open_file(path, cx);
        }
    }

    fn toggle_expand_all(&mut self, cx: &mut Context<'_, Self>) {
        if self.tree.all_directories_expanded() {
            self.tree.collapse_all_directories();
            cx.notify();
        } else {
            let to_load = self.tree.expand_all_directories();
            for dir in to_load {
                self.load_directory(dir, cx);
            }
            cx.notify();
        }
    }

    fn load_directory(&mut self, directory: String, cx: &mut Context<'_, Self>) {
        let (Some(conn), Some(cwd)) = (self.connection.clone(), self.workspace_root.clone()) else {
            return;
        };
        let generation = self.context_generation;
        self.tree.mark_loading(&directory);
        if directory.is_empty() {
            self.tree_error = None;
        }
        cx.notify();

        let dir_for_req = directory.clone();
        cx.spawn(async move |this, cx| {
            let payload = ProjectListEntriesInput {
                cwd,
                directory_path: Some(dir_for_req),
            };
            let res = conn
                .call::<list_entries::Payload, list_entries::Success>(
                    "projects.listEntries",
                    &payload,
                )
                .await;
            let _ = this.update(cx, |panel, cx| {
                if panel.context_generation != generation {
                    return;
                }
                match res {
                    Ok(result) => {
                        panel.tree.set_directory_entries(&directory, result.entries);
                        if directory.is_empty() {
                            panel.tree_error = None;
                        }
                    }
                    Err(err) => {
                        panel.tree.clear_loading(&directory);
                        if directory.is_empty() {
                            panel.tree_error = Some(err.to_string());
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Draws the Files tree.
    pub fn show_tree(&mut self, cx: &mut Context<'_, Self>) {
        self.showing_preview = false;
        #[cfg(feature = "zed-files")]
        {
            self.definition_lookup = None;
        }
        cx.notify();
    }

    /// Draws the file tab for `path`, which may end in `:line` or `:line:column`: the line is
    /// scrolled to the middle and flashes (`revealLine`).
    pub fn show_preview_at(&mut self, path: String, cx: &mut Context<'_, Self>) {
        let (file, line) = file_path::split_line_suffix(&path);
        let (file, line) = (file.to_owned(), line);
        self.pending_reveal = line;
        let already_loaded =
            matches!(&self.preview, PreviewState::Loaded { path, .. } if *path == file);
        self.show_preview(file, cx);
        if already_loaded {
            self.apply_pending_reveal(cx);
        }
    }

    /// Reveals `line` of the open file, now or when it has loaded (a chat link to `a.rs:42`).
    pub fn reveal_line(&mut self, line: usize, cx: &mut Context<'_, Self>) {
        self.pending_reveal = Some(line);
        self.apply_pending_reveal(cx);
    }

    /// Scrolls the pending line to the middle of the preview and flashes it for a moment.
    fn apply_pending_reveal(&mut self, cx: &mut Context<'_, Self>) {
        if self.held_file().is_some() {
            return;
        }
        let PreviewState::Loaded { raw_contents, .. } = &self.preview else {
            return;
        };
        let line_count = raw_contents.lines().count().max(1);
        let Some(line) = self.pending_reveal.take() else {
            return;
        };
        let line = line.clamp(1, line_count);
        let viewport = f32::from(self.preview_scroll.bounds().size.height);
        let top = PREVIEW_TOP_PAD_PX + (line - 1) as f32 * UI_LINE_HEIGHT_PX;
        let offset = (top - (viewport - UI_LINE_HEIGHT_PX) / 2.0).max(0.0);
        self.preview_scroll
            .set_offset(gpui_kit::point(px(0.0), px(-offset)));
        self.revealed_line = Some(line);
        self._reveal_flash = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(1_600))
                .await;
            let _ = this.update(cx, |panel, cx| {
                panel.revealed_line = None;
                cx.notify();
            });
        }));
        cx.notify();
    }

    /// Draws the file tab for `path`, loading it unless it is already shown.
    pub fn show_preview(&mut self, path: String, cx: &mut Context<'_, Self>) {
        let was_visible = self.showing_preview;
        self.showing_preview = true;
        let needs_read =
            self.pending_path.as_deref().or_else(|| self.preview.path()) != Some(path.as_str());
        if !was_visible && self.preview.path() != Some(&path) && self.preview.has_content() {
            self.present(PreviewState::Loading(path.clone()), cx);
            self.loading_hint = true;
        }
        if needs_read {
            self.open_file(path, cx);
        } else {
            cx.notify();
        }
    }

    pub fn held_file(&self) -> Option<&str> {
        let requested = self.pending_path.as_deref()?;
        self.preview
            .path()
            .filter(|shown| self.preview.has_content() && *shown != requested)
    }

    #[cfg(feature = "automation")]
    pub fn spike_files_state(&self, window: &Window, cx: &App) -> serde_json::Value {
        use gpui_kit::Focusable as _;
        let path = match &self.preview {
            PreviewState::Loaded { path, .. } => Some(path),
            _ => None,
        };
        let ready = self.editor.is_some();
        let focused = self
            .editor
            .as_ref()
            .is_some_and(|e| e.read(cx).focus_handle(cx).is_focused(window));
        #[cfg(feature = "zed-files")]
        let (ready, focused) = self.zed.as_ref().map_or((ready, focused), |e| {
            (true, e.read(cx).focus_handle(cx).is_focused(window))
        });
        let state = serde_json::json!({"path":path,"ready":ready,"focused":focused,"selected":self.selected_source(cx),"thread":self.thread,"pendingPath":self.pending_path,"previewPath":self.preview.path()});
        #[cfg(feature = "zed-files")]
        let state = {
            let mut state = state;
            state["hoverReady"] = self
                .definition_lookup
                .as_ref()
                .is_some_and(navigation::Lookup::has_target)
                .into();
            state
        };
        state
    }
    fn has_selection(&self, cx: &App) -> bool {
        #[cfg(feature = "zed-files")]
        if let Some(editor) = &self.zed {
            let editor = editor.read(cx);
            let selection = editor.selections.newest_anchor();
            return selection.start != selection.end
                && !crate::zed_preview::selection(editor, cx).is_empty();
        }
        self.editor
            .as_ref()
            .is_some_and(|editor| !editor.read(cx).selected_range().is_empty())
    }

    pub fn selected_source(&self, cx: &App) -> Option<SourceSelection> {
        let PreviewState::Loaded {
            path,
            #[cfg(feature = "zed-files")]
            raw_contents,
            ..
        } = &self.preview
        else {
            return None;
        };
        #[cfg(feature = "zed-files")]
        if let Some(zed) = &self.zed {
            let range = crate::zed_preview::selection(zed.read(cx), cx);
            if range.is_empty() {
                return None;
            }
            let raw_contents = zed_text::LineEnding::normalize_cow(raw_contents.as_str().into());
            return Some(SourceSelection {
                path: path.clone(),
                lines: SourceLines::from_selection(&raw_contents, range.clone())?,
                text: raw_contents.get(range)?.into(),
            });
        }
        let editor = self.editor.as_ref()?.read(cx);
        let range = editor.selected_range();
        if range.is_empty() {
            return None;
        }
        let text = editor.value();
        Some(SourceSelection {
            path: path.clone(),
            lines: SourceLines::from_selection(&text, range.clone())?,
            text: text.get(range)?.to_owned(),
        })
    }

    pub fn reveal_lines(
        &mut self,
        path: String,
        lines: SourceLines,
        excerpt: Option<String>,
        cx: &mut Context<'_, Self>,
    ) -> tokio::sync::oneshot::Receiver<Result<(), String>> {
        let (done, receiver) = tokio::sync::oneshot::channel();
        let reading = self.pending_path.as_deref() == Some(&path);
        let displayed =
            matches!(&self.preview, PreviewState::Loaded {path: current, ..} if current == &path);
        if !reading && (self.pending_path.is_some() || excerpt.is_some() || !displayed) {
            self.open_file(path, cx);
        }
        if let PreviewState::Error { message, .. } = &self.preview {
            let _ = done.send(Err(message.clone()));
        } else {
            self.reveal = Some(PendingReveal {
                lines,
                excerpt,
                done,
            });
        }
        receiver
    }

    fn remember_text(&mut self, preview: PreviewState) {
        if let PreviewState::Loaded {
            path, raw_contents, ..
        } = &preview
            && raw_contents.len() <= 512 * 1024
        {
            self.recent_text.retain(
                |p| !matches!(p, PreviewState::Loaded { path: other, .. } if other == path),
            );
            self.recent_text.push_front(preview);
            self.recent_text.truncate(8);
        }
    }

    pub fn release_closed_file(&mut self, path: &str, cx: &mut Context<'_, Self>) {
        if self.held_file() == Some(path)
            && let Some(pending) = self.pending_path.clone()
        {
            self.present(PreviewState::Loading(pending), cx);
            self.loading_hint = true;
        }
    }

    /// Re-reads the saved view choices; without a settings file the in-memory ones stay.
    fn reload_prefs(&mut self) {
        if let Some(path) = &self.prefs_path {
            self.prefs = view_prefs::ViewPrefs::load(Some(path));
        }
    }

    fn present(&mut self, next: PreviewState, cx: &mut Context<'_, Self>) {
        let switched = self.preview.path() != next.path();
        let unchanged = matches!((&self.preview, &next),
            (PreviewState::Loaded {raw_contents: a, truncated: ta, ..}, PreviewState::Loaded {raw_contents: b, truncated: tb, ..})
            if !switched && a == b && ta == tb);
        if !unchanged {
            self.editor = None;
            self.editor_subscription = None;
            #[cfg(feature = "zed-files")]
            {
                self.zed = None;
                self.definition_lookup = None;
                self.definition_press = None;
            }
            if let Some(highlight) = self.highlight.take() {
                highlight.dispose(cx);
            }
            self.revealed_line = None;
            self._reveal_flash = None;
        }
        if switched {
            self.recent_text.retain(|entry| entry.path() != next.path());
            // Another Files panel may have changed the saved choices since this one read them.
            self.reload_prefs();
            self.render_preview = next.path().is_some_and(|path| {
                let kind = file_kind::preview_kind(path);
                kind.rendered_by_default()
                    || (kind == PreviewKind::Markdown && self.prefs.markdown_preview)
            });
            self.crumb_menu = None;
        }
        let previous = std::mem::replace(&mut self.preview, next);
        if switched {
            cx.emit(FilesEvent::DisplayedFileChanged);
        }
        if let PreviewState::Image { .. } = previous {
            release_preview_image(previous, cx);
        } else if switched {
            self.remember_text(previous);
        }
        cx.notify();
    }

    fn open_file(&mut self, path: String, cx: &mut Context<'_, Self>) {
        self.preview_generation = self.preview_generation.wrapping_add(1);
        let generation = self.preview_generation;
        self.pending_path = None;
        #[cfg(feature = "zed-files")]
        {
            self.definition_lookup = None;
            self.definition_press = None;
        }
        self.reveal = None;
        self.range_error = None;
        // A file outside the workspace (a link to `/abs/file` or `~/file`) has no row in the
        // workspace tree, so only its preview opens.
        let host_path = path.starts_with('/') || path.starts_with("~/");
        if !host_path && let Some(parent) = std::path::Path::new(&path).parent() {
            for dir in parent
                .ancestors()
                .filter_map(|p| p.to_str())
                .filter(|p| !p.is_empty())
            {
                if self.tree.expand(dir) {
                    self.load_directory(dir.to_owned(), cx);
                }
            }
        }
        self.tree.select((!host_path).then(|| path.clone()));
        let (Some(conn), Some(cwd)) = (self.connection.clone(), self.workspace_root.clone()) else {
            self.present(
                PreviewState::Error {
                    path,
                    message: "Not connected to server.".into(),
                },
                cx,
            );
            return;
        };
        #[cfg(feature = "zed-files")]
        if self.php_preparation.is_none()
            && crate::zed_preview::enabled()
            && path.ends_with(".php")
            && !path.ends_with(".blade.php")
            && let Some(thread) = self.thread.clone()
        {
            let conn = conn.clone();
            let doc = conn_contract::source::PreparePhpNavigation {
                thread_id: thread,
                path: path.clone(),
            };
            self.php_preparation = Some(cx.spawn(async move |this, cx| {
                if conn.prepare_php_navigation(doc).await.is_err() {
                    let _ = this.update(cx, |panel, _| panel.php_preparation = None);
                }
            }));
        }
        let kind = file_kind::preview_kind(&path);
        if kind == PreviewKind::Pdf {
            self.present(PreviewState::Document { path }, cx);
            return;
        }
        #[cfg(feature = "zed-files")]
        if let Some(file) = self.definition_file.take()
            && file.relative_path == path
        {
            self.present(
                PreviewState::Loaded {
                    path,
                    raw_contents: file.contents,
                    truncated: file.truncated,
                },
                cx,
            );
            self.apply_pending_reveal(cx);
            return;
        }
        self.pending_path = Some(path.clone());
        if let Some(index) = self
            .recent_text
            .iter()
            .position(|p| p.path() == Some(&path))
            && let Some(cached) = self.recent_text.remove(index)
        {
            self.present(cached, cx);
        } else if !self.preview.has_content() {
            self.present(PreviewState::Loading(path.clone()), cx);
            self.loading_hint = false;
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(std::time::Duration::from_millis(150))
                    .await;
                let _ = this.update(cx, |panel, cx| {
                    if panel.preview_generation == generation
                        && matches!(panel.preview, PreviewState::Loading(_))
                    {
                        panel.loading_hint = true;
                        cx.notify();
                    }
                });
            })
            .detach();
        }
        if let PreviewKind::Image(mime) = kind {
            self.load_image(conn, path, mime, generation, cx);
            return;
        }
        let rel_path = path.clone();
        cx.spawn(async move |this, cx| {
            let payload = ProjectReadFileInput {
                cwd,
                relative_path: rel_path,
                allow_missing: None,
            };
            let res = conn
                .call::<read_file::Payload, read_file::Success>("projects.readFile", &payload)
                .await;
            let _ = this.update(cx, |panel, cx| {
                if panel.preview_generation != generation {
                    return;
                }
                panel.pending_path = None;
                match res {
                    Ok(result) if result.exists == Some(false) => {
                        if let Some(reveal) = panel.reveal.take() {
                            let _ = reveal.done.send(Err(FILE_NOT_FOUND.to_owned()));
                        }
                        panel.present(
                            PreviewState::Error {
                                path,
                                message: FILE_NOT_FOUND.to_owned(),
                            },
                            cx,
                        );
                    }
                    Ok(result) => {
                        panel.present(
                            PreviewState::Loaded {
                                path,
                                raw_contents: result.contents,
                                truncated: result.truncated,
                            },
                            cx,
                        );
                        panel.apply_pending_reveal(cx);
                    }
                    Err(err) => {
                        if let Some(reveal) = panel.reveal.take() {
                            let _ = reveal.done.send(Err(err.to_string()));
                        }
                        panel.present(
                            PreviewState::Error {
                                path,
                                message: err.to_string(),
                            },
                            cx,
                        );
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Downloads an image through a signed asset address and shows it (`PreviewImage`).
    fn load_image(
        &mut self,
        conn: Connection,
        path: String,
        mime: &'static str,
        generation: u64,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(thread_id) = self.thread_id.clone() else {
            self.pending_path = None;
            self.present(
                PreviewState::Error {
                    path,
                    message: "Open a thread to preview images.".to_owned(),
                },
                cx,
            );
            return;
        };
        let svg_renderer = cx.svg_renderer();
        let executor = cx.background_executor().clone();
        cx.spawn(async move |this, cx| {
            let res = conn.fetch_workspace_file_bytes(&thread_id, &path).await;
            // GPUI's own decoder, off the UI thread, so GIFs still animate and SVGs draw as before.
            let decoded = match res {
                Ok(bytes) => match image_format(mime) {
                    Some(format) => executor
                        .spawn(async move { decode_preview_image(format, bytes, svg_renderer) })
                        .await
                        .ok_or_else(|| "This image could not be decoded.".to_owned()),
                    None => Err("This image type cannot be shown.".to_owned()),
                },
                Err(err) => Err(err.to_string()),
            };
            let _ = this.update(cx, |panel, cx| {
                if panel.preview_generation != generation {
                    if let Ok(image) = decoded {
                        release_preview_image(PreviewState::Image { path, image }, cx);
                    }
                    return;
                }
                panel.pending_path = None;
                let preview = match decoded {
                    Ok(image) => PreviewState::Image { path, image },
                    Err(message) => PreviewState::Error { path, message },
                };
                panel.present(preview, cx);
            });
        })
        .detach();
    }

    /// Asks the Browser panel to show the open file (`openFileInPreview`): the server signs an
    /// address for it, and Chromium renders the page or the PDF.
    fn open_in_browser(&mut self, cx: &mut Context<'_, Self>) {
        let (Some(conn), Some(thread_id)) = (self.connection.clone(), self.thread_id.clone())
        else {
            return;
        };
        let path = match &self.preview {
            PreviewState::Loaded { path, .. } | PreviewState::Document { path } => path.clone(),
            _ => return,
        };
        cx.spawn(async move |this, cx| {
            if let Ok(url) = conn.workspace_file_url(&thread_id, &path).await {
                let _ = this.update(cx, |_, cx| {
                    cx.emit(FilesEvent::OpenInBrowser(url.to_string()));
                });
            }
        })
        .detach();
    }

    /// A round preview toolbar button; a pressed toggle brightens its glyph.
    fn toolbar_button(
        &self,
        id: &'static str,
        ax_id: &'static str,
        label: &str,
        icon: &'static str,
        pressed: bool,
        on_press: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> gpui_kit::Stateful<gpui_kit::Div> {
        let hover_bg = to_hsla(self.tokens.shell_highlight);
        let color = if pressed {
            to_hsla(self.tokens.foreground)
        } else {
            to_hsla(self.tokens.muted_foreground)
        };
        div()
            .id(id)
            .a11y_button(ax_id, label.to_owned())
            .conn_tooltip(label.to_owned(), &self.tokens)
            .size(px(TOOLBAR_BTN_SIZE_PX))
            .rounded(px(9999.0))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(move |s| s.bg(hover_bg))
            .on_mouse_down(MouseButton::Left, on_press)
            .child(superhero_icon(icon, 14.0, color))
    }

    /// The explorer's search toolbar. `beside_file` is the narrow column next to an open file,
    /// whose toolbar has no divider under it.
    fn render_tree_toolbar(
        &self,
        beside_file: bool,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        let field_bg = to_hsla(self.tokens.shell_field);
        let control_bg = to_hsla(self.tokens.shell_control);
        let control_border = to_hsla(self.tokens.shell_divider_header);
        let hover_bg = to_hsla(self.tokens.shell_highlight);
        let muted = to_hsla(self.tokens.muted_foreground);

        // `RefreshIcon refreshing={isPending}`: the refresh glyph spins while files load.
        let refreshing = self.tree.is_loading() || self.search_pending;
        let refresh_icon = superhero_icon("superhero/refresh.svg", 14.0, muted);
        let refresh_icon = if refreshing {
            refresh_icon
                .with_animation(
                    "files-refresh-spin",
                    Animation::new(std::time::Duration::from_secs(1)).repeat(),
                    |icon, delta| {
                        icon.with_transformation(Transformation::rotate(percentage(delta)))
                    },
                )
                .into_any_element()
        } else {
            refresh_icon.into_any_element()
        };
        let all_expanded = self.tree.all_directories_expanded();
        let has_dirs = self.tree.has_directories();
        let expand_icon = if all_expanded {
            "superhero/chevrons-down-up.svg"
        } else {
            "superhero/chevrons-up-down.svg"
        };

        // Explorer toolbar sits directly over the 256px tree column so the soft search field
        // starts 8px from the panel edge and its search icon aligns at 16px with the tree icons.
        let mut explorer_actions = h_flex()
            .flex_shrink_0()
            .h(px(TOOLBAR_HEIGHT_PX))
            .px(px(TOOLBAR_INNER_PAD_PX))
            .gap(px(2.0))
            .items_center()
            .rounded(px(9999.0))
            .bg(control_bg)
            .border_1()
            .border_color(control_border)
            .child(
                div()
                    .id("files-refresh-btn")
                    .a11y_button("panel.files.refresh", "Refresh workspace files")
                    .size(px(TOOLBAR_BTN_SIZE_PX))
                    .rounded(px(9999.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .conn_tooltip(
                        if refreshing {
                            "Refreshing\u{2026}"
                        } else {
                            "Refresh files"
                        },
                        &self.tokens,
                    )
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| this.refresh_files(cx)),
                    )
                    .child(refresh_icon),
            );

        if has_dirs {
            explorer_actions = explorer_actions.child(
                div()
                    .id("files-toggle-expand-btn")
                    .a11y_button(
                        "panel.files.toggle-expand",
                        if all_expanded {
                            "Collapse all folders"
                        } else {
                            "Expand all folders"
                        },
                    )
                    .conn_tooltip(
                        if all_expanded {
                            "Collapse all folders"
                        } else {
                            "Expand all folders"
                        },
                        &self.tokens,
                    )
                    .size(px(TOOLBAR_BTN_SIZE_PX))
                    .rounded(px(9999.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| this.toggle_expand_all(cx)),
                    )
                    .child(superhero_icon(expand_icon, 14.0, muted)),
            );
        }

        conn_ui::chrome::toolbar_row(&self.tokens)
            .p(px(TOOLBAR_PAD_PX))
            .when(beside_file, |row| row.border_b_0())
            .child(
                // Soft search field (`InputGroup variant="soft"`): h-8, pill radius, --shell-field fill.
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .h(px(TOOLBAR_HEIGHT_PX))
                    .rounded(px(9999.0))
                    .bg(field_bg)
                    .border_1()
                    .border_color(control_border)
                    .px(px(9.0))
                    .gap(px(TREE_LABEL_GAP_PX))
                    .items_center()
                    // `FileSearchField`: Escape clears the search and leaves the field.
                    .on_key_down(
                        cx.listener(|this, event: &gpui_kit::KeyDownEvent, window, cx| {
                            if event.keystroke.key == "escape" {
                                this.search_input
                                    .update(cx, |input, cx| input.set_value("", window, cx));
                                window.blur(cx);
                                cx.stop_propagation();
                            }
                        }),
                    )
                    .child(superhero_icon("superhero/search.svg", 14.0, muted))
                    .child(
                        div().flex_1().min_w_0().child(
                            Input::new(&self.search_input)
                                .appearance(false)
                                .pl_0()
                                .text_size(px(UI_TEXT_PX)),
                        ),
                    ),
            )
            .child(explorer_actions)
    }

    fn render_preview_subheader(
        &self,
        navigator: Entity<navigator::Navigator>,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        let fg = to_hsla(self.tokens.foreground);
        let muted = to_hsla(self.tokens.muted_foreground);
        let control_border = to_hsla(self.tokens.shell_divider_header);
        let mut row = conn_ui::chrome::toolbar_row(&self.tokens).p(px(TOOLBAR_PAD_PX));
        if let Some(path) = self.preview.path() {
            // The path sits straight on the panel: no back button and no pill, a 4px inset.
            row = row
                .child(
                    h_flex()
                        .flex_1()
                        .min_w_0()
                        .h(px(TOOLBAR_HEIGHT_PX))
                        .items_center()
                        .px(px(PATH_INSET_PX))
                        .child(self.render_breadcrumbs(path, fg, muted, cx)),
                )
                .children(self.render_crumb_menu(path, cx))
                .children(self.render_preview_actions(cx));
        }
        if self.workspace_root.is_some() {
            let open = navigator.read(cx).open;
            let label = if open {
                "Hide file explorer"
            } else {
                "Show file explorer"
            };
            row = row.child(
                conn_ui::chrome::icon_button(
                    "files-toggle-navigator",
                    "superhero/file-tree.svg",
                    &self.tokens,
                    false,
                    cx.listener(move |_, _, _, cx| {
                        navigator.update(cx, |state, _| state.toggle());
                        cx.notify();
                    }),
                )
                .a11y_button("panel.files.toggle-navigator", label)
                .test_support()
                .aria_expanded(open)
                .tab_index(0)
                .conn_tooltip(label, &self.tokens)
                .size(px(TOOLBAR_HEIGHT_PX))
                .flex_shrink_0()
                .border_1()
                .border_color(control_border)
                .bg(to_hsla(self.tokens.shell_control)),
            );
        }
        row
    }

    fn render_preview_actions(&self, cx: &mut Context<'_, Self>) -> Option<impl IntoElement> {
        let path = self.preview.path()?;
        let control_bg = to_hsla(self.tokens.shell_card).blend(to_hsla(self.tokens.shell_control));
        let control_border = to_hsla(self.tokens.shell_divider_header);
        let kind = file_kind::preview_kind(path);
        let loaded = matches!(self.preview, PreviewState::Loaded { .. });
        let document = matches!(self.preview, PreviewState::Document { .. });
        let mut group = h_flex()
            .flex_shrink_0()
            .h(px(TOOLBAR_HEIGHT_PX))
            .px(px(TOOLBAR_INNER_PAD_PX))
            .gap(px(2.0))
            .items_center()
            .rounded(px(9999.0))
            .bg(control_bg)
            .border_1()
            .border_color(control_border);
        let mut buttons = 0;
        if kind.opens_in_browser() && (loaded || document) {
            group = group.child(self.toolbar_button(
                "files-preview-browser-btn",
                "panel.files.preview-browser",
                "Open file in browser",
                "superhero/globe.svg",
                false,
                cx.listener(|this, _, _, cx| this.open_in_browser(cx)),
            ));
            buttons += 1;
        }
        if self.has_selection(cx) {
            group = group.child(self.toolbar_button(
                "files-preview-attach-btn",
                "panel.files.attach",
                "Add selection",
                "superhero/attach.svg",
                false,
                cx.listener(|panel, _, _, cx| {
                    if let Some(source) = panel.selected_source(cx) {
                        cx.emit(FilesEvent::Attach(source));
                    }
                }),
            ));
            buttons += 1;
        }
        (buttons > 0).then_some(group)
    }

    /// The file tree. `beside_file` is the explorer column next to an open file: no top padding,
    /// since its toolbar has no divider.
    fn render_tree_column(
        &self,
        beside_file: bool,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        let muted = to_hsla(self.tokens.muted_foreground);
        let fg = to_hsla(self.tokens.foreground);
        // Pierre tree theme (`pierre-tree-theme.ts`):
        // --trees-hover-bg-override: var(--shell-highlight)
        // --trees-selected-bg-override: color-mix(in srgb, var(--foreground) 11%, transparent)
        let hover_bg = to_hsla(self.tokens.shell_highlight);
        let selected_bg = to_hsla(self.tokens.foreground.with_alpha(0.11));

        let mut col = v_flex()
            .id("files-tree-scroll")
            .test_support()
            .a11y_group("panel.files.tree", "File tree")
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_y_scroll()
            .px(px(8.0))
            .pb(px(8.0))
            .pt(px(if beside_file { 0.0 } else { 8.0 }));

        // Status lines sit where a top-level row's name sits.
        if self.workspace_root.is_none() {
            return col.child(tree_status("Open a project to browse files.", muted));
        }
        if self.tree.is_root_loading() && !self.tree.has_loaded("") {
            return col.child(tree_status("Loading files\u{2026}", muted));
        }
        if let Some(err) = self.tree_error.as_ref().or(self.search_error.as_ref()) {
            // Click to retry.
            return col.child(
                tree_status_row()
                    .id("files-tree-error")
                    .test_support()
                    .a11y_button("panel.files.retry", "Retry loading files")
                    .cursor_pointer()
                    .text_color(to_hsla(self.tokens.destructive_foreground))
                    .on_click(cx.listener(|this, _, _, cx| this.refresh_files(cx)))
                    .child(format!("{err} Click to retry.")),
            );
        }

        let rows = self.tree.visible_rows();
        if rows.is_empty() {
            return col.child(if self.tree.query().trim().is_empty() {
                tree_status("This folder is empty.", muted).into_any_element()
            } else if self.search_pending {
                tree_status("Loading files\u{2026}", muted).into_any_element()
            } else {
                tree_status("No matching files.", muted).into_any_element()
            });
        }
        let selected = self.tree.selected();
        for row in rows {
            let is_dir = row.kind == ProjectEntryKind::Directory;
            let is_selected = selected == Some(row.path.as_str());
            let indent_px = 8.0 + (row.depth as f32) * 19.0;
            let row_path = row.path.clone();
            let text_color = if row.ignored && !is_selected {
                muted
            } else {
                fg
            };
            // A solid Pierre folder (closed or open) fills the icon slot; there is no arrow.
            let icon = if is_dir {
                file_icons::folder_icon(row.expanded, self.tokens.appearance)
            } else {
                file_icons::file_icon(&row.name, self.tokens.appearance)
            };

            let item = h_flex()
                .id(SharedString::from(format!("tree-row-{}", row.path)))
                .test_support()
                .a11y_button(format!("panel.files.row.{}", row.path), row.name.clone())
                .h(px(TREE_ROW_HEIGHT_PX))
                .flex_shrink_0()
                .pl(px(indent_px))
                .pr(px(8.0))
                .gap(px(TREE_LABEL_GAP_PX))
                .items_center()
                .rounded(px(TREE_ROW_RADIUS_PX))
                .cursor_pointer()
                .when(is_selected, |el| el.bg(selected_bg))
                .when(!is_selected, |el| el.hover(move |s| s.bg(hover_bg)))
                .on_drag(
                    file_path::FileMentionDrag {
                        path: row_path.clone(),
                    },
                    {
                        let (fg, bg) = (
                            to_hsla(self.tokens.foreground),
                            to_hsla(self.tokens.shell_highlight),
                        );
                        move |drag, _, _, cx| {
                            let label = drag
                                .path
                                .rsplit('/')
                                .next()
                                .unwrap_or(&drag.path)
                                .to_owned();
                            cx.new(|_| MentionDragPreview { label, fg, bg })
                        }
                    },
                )
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener({
                        let path = row_path.clone();
                        move |this, event: &MouseDownEvent, _, cx| {
                            cx.stop_propagation();
                            this.row_menu = Some(RowMenu {
                                path: path.clone(),
                                position: event.position,
                            });
                            cx.notify();
                        }
                    }),
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        if is_dir {
                            if this.tree.toggle_directory(&row_path) {
                                this.load_directory(row_path.clone(), cx);
                            } else {
                                cx.notify();
                            }
                        } else {
                            this.tree.select(Some(row_path.clone()));
                            cx.emit(FilesEvent::OpenFile(row_path.clone()));
                            cx.notify();
                        }
                    }),
                )
                .child(
                    div()
                        .w(px(16.0))
                        .flex()
                        .flex_shrink_0()
                        .items_center()
                        .justify_center()
                        .child(file_icons::icon_img(icon.asset, 16.0)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .line_height(px(UI_LINE_HEIGHT_PX))
                        .text_color(text_color)
                        .child(row.name),
                );
            col = col.child(item);
        }

        col
    }

    /// The file's floating control group, over the editor's top-right corner like the
    /// Terminal's action group (`absolute right-2 top-2`): it takes no row, so line 1 starts at
    /// the same height as in any file. Round icon-only buttons: the rendered view (Markdown
    /// preview, table), word wrap, copy, and an ellipsis with the other file actions.
    fn render_file_controls(&self, cx: &mut Context<'_, Self>) -> Option<impl IntoElement> {
        let loaded = matches!(self.preview, PreviewState::Loaded { .. });
        let document = matches!(self.preview, PreviewState::Document { .. });
        let path = self.preview.path().filter(|_| loaded || document)?;
        let kind = file_kind::preview_kind(path);
        let rendered = kind.has_rendered_view() && self.render_preview;
        let mut group = h_flex()
            .id("files-file-controls")
            .test_support()
            .absolute()
            .top(px(8.0))
            .right(px(8.0))
            .h(px(TOOLBAR_HEIGHT_PX))
            .px(px(TOOLBAR_INNER_PAD_PX))
            .gap(px(2.0))
            .items_center()
            .rounded(px(9999.0))
            .bg(to_hsla(self.tokens.shell_control))
            .border_1()
            .border_color(to_hsla(self.tokens.shell_divider_header));
        if loaded {
            let switch = match kind {
                PreviewKind::Markdown if !self.render_preview => {
                    Some(("superhero/show.svg", "Preview Markdown"))
                }
                PreviewKind::Delimited { .. } if !self.render_preview => {
                    Some(("superhero/table.svg", "Show table"))
                }
                kind if kind.has_rendered_view() => Some(("superhero/code.svg", "Show source")),
                _ => None,
            };
            if let Some((icon, label)) = switch {
                group = group.child(
                    self.toolbar_button(
                        "files.preview-render",
                        "panel.files.preview-render",
                        label,
                        icon,
                        self.render_preview,
                        cx.listener(|this, _, _, cx| {
                            cx.stop_propagation();
                            this.render_preview = !this.render_preview;
                            if this.preview.path().map(file_kind::preview_kind)
                                == Some(PreviewKind::Markdown)
                            {
                                this.prefs.markdown_preview = this.render_preview;
                                this.prefs.save(this.prefs_path.as_deref());
                            }
                            cx.notify();
                        }),
                    )
                    .test_support(),
                );
            }
            if !rendered {
                group = group.child(
                    self.toolbar_button(
                        "files-preview-wrap-btn",
                        "panel.files.preview-wrap",
                        if self.prefs.word_wrap {
                            "Disable word wrap"
                        } else {
                            "Enable word wrap"
                        },
                        "superhero/wrap-lines.svg",
                        self.prefs.word_wrap,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.set_word_wrap(!this.prefs.word_wrap, window, cx);
                        }),
                    )
                    .test_support(),
                );
            }
            group = group.child(
                self.toolbar_button(
                    "files-preview-copy-btn",
                    "panel.files.preview-copy",
                    if self.copied {
                        "Copied"
                    } else {
                        "Copy contents"
                    },
                    if self.copied {
                        "superhero/check.svg"
                    } else {
                        "superhero/copy.svg"
                    },
                    self.copied,
                    cx.listener(|this, _, _, cx| {
                        cx.stop_propagation();
                        if let PreviewState::Loaded { raw_contents, .. } = &this.preview {
                            cx.write_to_clipboard(ClipboardItem::new_string(raw_contents.clone()));
                            this.show_copied(cx);
                        }
                    }),
                )
                .test_support(),
            );
        }
        let menu_path = path.to_owned();
        group = group.child(
            self.toolbar_button(
                "files-preview-more-btn",
                "panel.files.preview-more",
                "More actions",
                "superhero/more-horizontal.svg",
                self.row_menu.is_some(),
                cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    this.row_menu = Some(RowMenu {
                        path: menu_path.clone(),
                        position: event.position,
                    });
                    cx.notify();
                }),
            )
            .test_support(),
        );
        Some(group)
    }

    /// Turns word wrap on or off for every file, now and after a restart.
    fn set_word_wrap(&mut self, wrap: bool, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.prefs.word_wrap = wrap;
        self.prefs.save(self.prefs_path.as_deref());
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| editor.set_soft_wrap(wrap, window, cx));
        }
        #[cfg(feature = "zed-files")]
        if let Some(editor) = &self.zed {
            editor.update(cx, |e, cx| crate::zed_preview::set_wrap(e, wrap, cx));
        }
        cx.notify();
    }

    fn render_preview_column(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        let muted = to_hsla(self.tokens.muted_foreground);
        let body = v_flex().id("files-editor-host").flex_1().min_h_0().w_full();
        let container = v_flex()
            .id("files-preview-scroll")
            .a11y_group("panel.files.preview", "File preview")
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.preview_scroll);

        match &self.preview {
            PreviewState::Empty => container
                .items_center()
                .justify_center()
                .child(muted_message("Select a file to preview.", muted)),
            PreviewState::Loading(_) if !self.loading_hint => container,
            PreviewState::Loading(path) => container
                .items_center()
                .justify_center()
                .child(muted_message(&format!("Loading {path}…"), muted)),
            PreviewState::Error { path, message } => container
                .items_center()
                .justify_center()
                .px(px(16.0))
                .child(muted_message(
                    &format!("Could not read {path}: {message}"),
                    muted,
                )),
            PreviewState::Image { image, .. } => container
                .items_center()
                .justify_center()
                .p(px(12.0))
                .child(
                    img(ImageSource::Render(image.clone()))
                        .object_fit(ObjectFit::Contain)
                        .max_w_full()
                        .max_h_full(),
                ),
            PreviewState::Document { .. } => container
                .items_center()
                .justify_center()
                .px(px(16.0))
                .child(muted_message(
                    "PDFs open in the Browser panel. Use \u{201c}Open file in browser\u{201d} above.",
                    muted,
                )),
            PreviewState::Loaded {
                path,
                raw_contents,
                ..
            } if self.render_preview && file_kind::preview_kind(path).has_rendered_view() => {
                match file_kind::preview_kind(path) {
                    PreviewKind::Delimited { delimiter } => self.render_table(
                        container,
                        &file_kind::parse_delimited(raw_contents, delimiter, file_kind::MAX_TABLE_ROWS),
                        cx,
                    ),
                    _ => container.px(px(16.0)).py(px(12.0)).child(match &self.markdown {
                        Some(render) => render(&format!("file-preview-{path}"), raw_contents, &self.tokens),
                        None => div().child(raw_contents.clone()).into_any_element(),
                    }),
                }
            }
            PreviewState::Loaded {
                path,
                raw_contents,
                truncated,
            } => {
                let prefs = crate::editor_settings::current(cx);
                let family = crate::editor_settings::family(cx);
                let font_id = cx.text_system().resolve_font(&gpui_kit::font(family.clone()));
                let size = px(prefs.font_size);
                #[cfg(feature = "zed-files")]
                if crate::zed_preview::enabled() && path.ends_with(".php") && !*truncated {
                    let editor = self.zed.get_or_insert_with(|| {
                        let editor = crate::zed_preview::open(raw_contents, self.prefs.word_wrap, window, cx);
                        self.editor_subscription = Some(cx.subscribe(
                            &editor,
                            |_, _, event: &zed_editor::EditorEvent, cx| {
                                if matches!(event, zed_editor::EditorEvent::SelectionsChanged { .. }) {
                                    cx.notify();
                                }
                            },
                        ));
                        editor
                    });
                    if self.pending_path.is_none() && let Some(reveal) = self.reveal.take() {
                        let result = editor.update(cx, |editor, cx| {
                            crate::zed_preview::reveal(
                                editor, raw_contents, reveal.lines, reveal.excerpt.as_deref(), cx,
                            )
                        });
                        let _ = reveal.done.send(result);
                    }
                    let body = body.when_some(self.range_error.as_ref(), |body, error| body.child(muted_message(error, muted)));
                    let gutter_pad = cx.text_system().ch_width(font_id, size).unwrap_or_default();
                    return body.w_auto()
                        .py(px(FILE_TEXT_INSET_PX))
                        .ml(px(FILE_TEXT_INSET_PX) - gutter_pad)
                        .child(editor.clone())
                        .on_mouse_move(cx.listener(|panel, event: &gpui_kit::MouseMoveEvent, window, cx| {
                            if event.pressed_button.is_none() && (event.modifiers == gpui_kit::Modifiers::command() || event.modifiers == gpui_kit::Modifiers::default()) {
                                panel.zed_definition_at(event.position, false, window, cx);
                            } else {
                                panel.cancel_hover();
                            }
                        }))
                        .on_mouse_exit(cx.listener(|panel, _, _, _| panel.cancel_hover()))
                        .capture_any_mouse_down(cx.listener(|panel, event: &MouseDownEvent, _, _| {
                            panel.definition_press = (event.button == MouseButton::Left
                                && event.modifiers == gpui_kit::Modifiers::command()
                                && event.click_count == 1).then_some(event.position);
                        }))
                        .capture_any_mouse_up(cx.listener(|panel, event: &gpui_kit::MouseUpEvent, window, cx| {
                            if let Some(start) = panel.definition_press.take()
                                && event.button == MouseButton::Left
                                && event.modifiers == gpui_kit::Modifiers::command()
                                && (event.position - start).magnitude() <= 4.0
                            {
                                panel.zed_definition_at(event.position, true, window, cx);
                            }
                        }));
                }
                let editor = self.editor.get_or_insert_with(|| {
                    let language = (raw_contents.len() <= 512 * 1024)
                        .then(|| std::path::Path::new(path).extension()?.to_str())
                        .flatten()
                        .unwrap_or("text");
                    let panel = cx.entity().downgrade();
                    let editor = cx.new(|cx| {
                        let mut editor = EditorState::new(window, cx)
                            .language(language.to_owned())
                            .default_value(raw_contents.clone())
                            .soft_wrap(self.prefs.word_wrap)
                            .line_number(true);
                        if path.ends_with(".php")
                            && !*truncated
                            && let (Some(conn), Some(thread)) = (&self.connection, &self.thread)
                        {
                            definition::configure(
                                &mut editor,
                                conn.clone(),
                                thread.clone(),
                                path.clone(),
                                panel,
                            );
                        }
                        editor
                    });
                    self.editor_subscription = Some(cx.observe(&editor, |_, _, cx| cx.notify()));
                    editor
                });
                let mut body = body;
                if self.reveal.is_some() && editor.read(cx).line_height().is_none() {
                    let panel = cx.entity().downgrade();
                    window.on_next_frame(move |_, cx| {
                        let _ = panel.update(cx, |_, cx| cx.notify());
                    });
                } else if self.pending_path.is_none() && let Some(reveal) = self.reveal.take() {
                    let text = editor.read(cx).value();
                    let range = reveal.lines.bytes(&text).filter(|r| {
                        reveal.excerpt.as_ref().is_none_or(|excerpt| {
                            text.get(r.clone()).is_some_and(|actual| {
                                actual == excerpt
                                    || actual.replace("\r\n", "\n") == excerpt.replace("\r\n", "\n")
                            })
                        })
                    });
                    if let Some(range) = range {
                        if let Some(old) = self.highlight.take() {
                            old.dispose(cx);
                        }
                        self.highlight = Some(editor.update(cx, |e, cx| {
                            let row = e
                                .display_map()
                                .buffer_line_to_display_row(reveal.lines.start_line - 1);
                            let mut offset = e.scroll_offset();
                            if let Some(height) = e.line_height() {
                                offset.y = -height * row.saturating_sub(2) as f32;
                                e.set_scroll_offset(offset, cx);
                            }
                            e.create_range_decorations_collection(
                                vec![
                                    RangeDecoration::new(range)
                                        .with_style(RangeDecorationStyle::Fill),
                                ],
                                cx,
                            )
                        }));
                        let _ = reveal.done.send(Ok(()));
                    } else {
                        let message =
                            "The requested lines are missing or their contents have changed.";
                        self.range_error = Some(message.into());
                        let _ = reveal.done.send(Err(message.into()));
                    }
                }
                if let Some(error) = &self.range_error {
                    body = body.child(muted_message(error, muted));
                }
                if *truncated {
                    body = body.child(muted_message("File preview was truncated.", muted));
                }
                // Kit pads its gutter to three digits and starts it six pixels inside the input.
                let digits = editor.read(cx).text().lines_len().max(1).ilog10() + 1;
                let space = cx.text_system().advance(font_id, size, ' ').map(|s| s.width).unwrap_or_default();
                let gutter_pad = px(6.0) + space * 3u32.saturating_sub(digits) as f32;
                body.w_auto().ml(px(FILE_TEXT_INSET_PX) - gutter_pad).child(
                    Editor::new(editor)
                        .font_family(family)
                        .text_size(px(prefs.font_size))
                        .line_height(gpui_kit::relative(prefs.line_height))
                        .appearance(false)
                        .bordered(false)
                        .readonly(true)
                        .size_full(),
                )
            }
        }
    }
}

impl FilesPanel {
    /// Runs a row-menu action on the workspace-relative `path`.
    fn run_row_action(&mut self, action: RowAction, path: &str, cx: &mut Context<'_, Self>) {
        self.row_menu = None;
        let root = self.workspace_root.clone().unwrap_or_default();
        let absolute = file_path::absolute_path(&root, path);
        let spawn = |args: &[&str]| {
            if let Err(error) = std::process::Command::new("open").args(args).spawn() {
                eprintln!("open {args:?}: {error}");
            }
        };
        match action {
            RowAction::Open => spawn(&[&absolute]),
            RowAction::Reveal => spawn(&["-R", &absolute]),
            RowAction::OpenWith(editor) => match editor.app_name() {
                Some(app) => spawn(&["-a", app, &absolute]),
                None => spawn(&[&absolute]),
            },
            RowAction::CopyRelativePath => {
                cx.write_to_clipboard(ClipboardItem::new_string(path.to_owned()));
            }
            RowAction::CopyFullPath => cx.write_to_clipboard(ClipboardItem::new_string(absolute)),
            RowAction::CopyMention => {
                cx.write_to_clipboard(ClipboardItem::new_string(file_path::mention(path)));
            }
            RowAction::AddToChat => cx.emit(FilesEvent::AddToChat(file_path::mention(path))),
        }
        cx.notify();
    }

    /// The context menu of a tree row, or the preview's `Open in` menu: Open, Reveal in Finder
    /// and Open with an editor (these need the file on this Mac), then the copy actions.
    fn render_row_menu(&self, cx: &mut Context<'_, Self>) -> Option<gpui_kit::AnyElement> {
        let menu = self.row_menu.as_ref()?;
        let tokens = &self.tokens;
        let fg = to_hsla(tokens.popover_foreground);
        let muted = to_hsla(tokens.muted_foreground);
        let hover = conn_ui::chrome::MenuHighlight::new(tokens);
        let divider = to_hsla(tokens.shell_divider);
        let local = self.workspace_root.as_deref().is_some_and(|root| {
            std::path::Path::new(&file_path::absolute_path(root, &menu.path)).exists()
        });

        let item = |id: &str,
                    label: String,
                    icon: &'static str,
                    action: RowAction,
                    cx: &mut Context<'_, Self>| {
            let path = menu.path.clone();
            let group = SharedString::from(format!("files-row-menu-{id}"));
            h_flex()
                .id(group.clone())
                .group(group.clone())
                .a11y_button(format!("panel.files.row-menu.{id}"), label.clone())
                .test_support()
                .items_center()
                .gap(px(8.0))
                .min_h(px(28.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .text_color(fg)
                .hover(move |s| hover.hover_style(s))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.run_row_action(action, &path, cx);
                }))
                .child(
                    superhero_icon(icon, 14.0, muted)
                        .group_hover(group, move |s| s.text_color(hover.fg)),
                )
                .child(div().flex_1().min_w_0().truncate().child(label))
        };
        let separator = || div().my(px(3.0)).h(px(1.0)).bg(divider);

        let mut list = v_flex().gap(px(1.0));
        if local {
            list = list
                .child(item(
                    "open",
                    "Open".to_owned(),
                    "superhero/external-link.svg",
                    RowAction::Open,
                    cx,
                ))
                .child(item(
                    "reveal",
                    "Reveal in Finder".to_owned(),
                    "superhero/folder.svg",
                    RowAction::Reveal,
                    cx,
                ));
            for editor in EditorTarget::ALL {
                // Files no longer offers Cursor (Nick dropped "Open in Cursor").
                if editor.app_name().is_none() || editor == EditorTarget::Cursor {
                    continue;
                }
                list = list.child(item(
                    &format!(
                        "open-with-{}",
                        editor.label().to_ascii_lowercase().replace(' ', "-")
                    ),
                    format!("Open with {}", editor.label()),
                    "superhero/code.svg",
                    RowAction::OpenWith(editor),
                    cx,
                ));
            }
            list = list.child(separator());
        }
        list = list
            .child(item(
                "copy-relative",
                "Copy relative path".to_owned(),
                "superhero/copy.svg",
                RowAction::CopyRelativePath,
                cx,
            ))
            .child(item(
                "copy-full",
                "Copy full path".to_owned(),
                "superhero/copy.svg",
                RowAction::CopyFullPath,
                cx,
            ))
            .child(item(
                "copy-mention",
                "Copy mention".to_owned(),
                "superhero/copy.svg",
                RowAction::CopyMention,
                cx,
            ))
            .child(item(
                "add-to-chat",
                "Add to chat".to_owned(),
                "superhero/comment-text.svg",
                RowAction::AddToChat,
                cx,
            ));

        let card = v_flex()
            .id("files-row-menu")
            .a11y(gpui_kit::Role::Menu, "panel.files.row-menu", "File actions")
            .w(px(220.0))
            .p(px(4.0))
            .rounded(px(12.0))
            .bg(to_hsla(tokens.popover))
            .border_1()
            .border_color(to_hsla(tokens.foreground.with_alpha(0.08)))
            .shadow(vec![conn_ui::chrome::dropdown_glass_shadow(tokens)])
            .floating_surface()
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.row_menu = None;
                cx.notify();
            }))
            .child(list);
        Some(
            deferred(anchored().position(menu.position).child(card))
                .with_priority(7)
                .into_any_element(),
        )
    }
}

/// The GPUI image format for a MIME type the file preview offers.
/// The most pixels a still preview keeps: a 4K screen's worth (33 MB of BGRA). A bigger picture
/// is scaled down to fit, which the pane, at most a window wide, never shows past anyway.
/// Animated images keep their size and frames.
const MAX_PREVIEW_PIXELS: u64 = 3840 * 2160;

/// Decodes `bytes` with GPUI's own decoder, as `img(ImageSource::Image)` would, and scales a
/// still picture past [`MAX_PREVIEW_PIXELS`] down. Slow: run it off the UI thread.
fn decode_preview_image(
    format: ImageFormat,
    bytes: Vec<u8>,
    svg_renderer: gpui_kit::SvgRenderer,
) -> Option<Arc<RenderImage>> {
    let decoded = Image::from_bytes(format, bytes)
        .to_image_data(svg_renderer)
        .ok()?;
    if decoded.frame_count() != 1 {
        return Some(decoded);
    }
    let size = decoded.size(0);
    let (width, height) = (
        u32::try_from(size.width.0).ok()?,
        u32::try_from(size.height.0).ok()?,
    );
    let pixels = u64::from(width) * u64::from(height);
    if pixels <= MAX_PREVIEW_PIXELS {
        return Some(decoded);
    }
    let scale = (MAX_PREVIEW_PIXELS as f64 / pixels as f64).sqrt();
    let fit = |side: u32| ((f64::from(side) * scale).floor() as u32).max(1);
    // Channel order does not matter to the resize, so the BGRA pixels stay BGRA.
    let frame = image::RgbaImage::from_raw(width, height, decoded.as_bytes(0)?.to_vec())?;
    let scaled = conn_image_cache::pixels::crop_resize(
        &frame,
        (0, 0, width, height),
        (fit(width), fit(height)),
    );
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(scaled)])))
}

/// Frees an image preview's window texture once it leaves the screen. Deferred, so a window
/// painting right now is back in the app and loses the texture too.
fn release_preview_image(preview: PreviewState, cx: &mut gpui_kit::App) {
    if let PreviewState::Image { image, .. } = preview {
        cx.defer(move |cx| cx.drop_image(image, None));
    }
}

fn image_format(mime: &str) -> Option<ImageFormat> {
    match mime {
        "image/png" => Some(ImageFormat::Png),
        "image/jpeg" => Some(ImageFormat::Jpeg),
        "image/gif" => Some(ImageFormat::Gif),
        "image/webp" => Some(ImageFormat::Webp),
        "image/svg+xml" => Some(ImageFormat::Svg),
        "image/bmp" => Some(ImageFormat::Bmp),
        _ => None,
    }
}

impl FilesPanel {
    /// The table preview (`DelimitedTablePreview`): a header row over the data rows, in a grid
    /// that scrolls sideways when it is wider than the panel.
    fn render_table(
        &self,
        container: gpui_kit::Stateful<gpui_kit::Div>,
        rows: &[Vec<String>],
        cx: &App,
    ) -> gpui_kit::Stateful<gpui_kit::Div> {
        let fg = to_hsla(self.tokens.foreground);
        let muted = to_hsla(self.tokens.muted_foreground);
        let divider = to_hsla(self.tokens.shell_divider);
        let head_bg = to_hsla(self.tokens.shell_highlight);
        let mono = mono_font_family(cx);
        let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
        if columns == 0 {
            return container
                .items_center()
                .justify_center()
                .child(muted_message("This file is empty.", muted));
        }
        let cell = |text: &str, header: bool| {
            div()
                .w(px(160.0))
                .flex_shrink_0()
                .px(px(10.0))
                .py(px(4.0))
                .truncate()
                .border_r_1()
                .border_color(divider)
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .when(header, |el| el.font_weight(gpui_kit::FontWeight::MEDIUM))
                .text_color(fg)
                .child(text.to_owned())
        };
        let mut grid = v_flex().min_w_full();
        for (index, row) in rows.iter().enumerate() {
            let header = index == 0;
            let mut line = h_flex()
                .border_b_1()
                .border_color(divider)
                .when(header, |el| el.bg(head_bg))
                .when(!header, |el| el.font_family(mono.clone()));
            for column in 0..columns {
                line = line.child(cell(row.get(column).map_or("", String::as_str), header));
            }
            grid = grid.child(line);
        }
        let note = (rows.len() >= file_kind::MAX_TABLE_ROWS).then(|| {
            div()
                .px(px(10.0))
                .py(px(6.0))
                .text_size(px(STATUS_TEXT_PX))
                .line_height(px(STATUS_LINE_HEIGHT_PX))
                .text_color(muted)
                .child(format!(
                    "Showing the first {} rows.",
                    file_kind::MAX_TABLE_ROWS
                ))
        });
        container.overflow_x_scroll().child(grid).children(note)
    }
}

impl Render for FilesPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) -> impl IntoElement {
        let navigator = navigator::Navigator::state(window, cx);
        if self.showing_preview {
            let header = self
                .render_preview_subheader(navigator.clone(), cx)
                .into_any_element();
            let editor = v_flex()
                .flex_1()
                .min_w_0()
                .min_h_0()
                .h_full()
                .child(
                    v_flex()
                        .id("file-preview-viewport")
                        .test_support()
                        .relative()
                        .flex_1()
                        .min_h_0()
                        .w_full()
                        .overflow_hidden()
                        .child(self.render_preview_column(window, cx))
                        .children(self.render_file_controls(cx)),
                )
                .into_any_element();
            return v_flex()
                .size_full()
                .min_w_0()
                .child(header)
                .child(self.render_file_split(editor, navigator, cx))
                .children(self.render_row_menu(cx))
                .into_any_element();
        }
        v_flex()
            .size_full()
            .child(self.render_tree_toolbar(false, cx))
            .child(self.render_tree_column(false, cx))
            .children(self.render_row_menu(cx))
            .into_any_element()
    }
}

impl FilesPanel {
    /// The breadcrumb trail (`FileBreadcrumbs`): the project, each folder and the file. A folder
    /// crumb reveals that folder in the tree; the chevron after it opens its contents menu.
    fn render_breadcrumbs(
        &self,
        path: &str,
        fg: gpui_kit::Hsla,
        muted: gpui_kit::Hsla,
        cx: &mut Context<'_, Self>,
    ) -> impl IntoElement {
        let active_bg = to_hsla(self.tokens.shell_highlight);
        let project = self.project_name();
        let crumbs = file_path::breadcrumbs(&project, path);
        let last = crumbs.len().saturating_sub(1);
        let mut row = h_flex()
            .id("files-breadcrumbs")
            .test_support()
            .a11y_group("panel.files.breadcrumbs", "File path")
            .w_full()
            .items_center()
            .overflow_x_scroll()
            .track_scroll(&self.crumb_scroll)
            .text_size(px(BREADCRUMB_TEXT_PX))
            .line_height(px(UI_LINE_HEIGHT_PX));
        // A long trail scrolls, kept at its end where the file is; a new path scrolls to its end.
        if self.crumbs_scrolled_for.borrow().as_deref() != Some(path) {
            // Each folder contributes a label and a separator.
            self.crumb_scroll.scroll_to_item(last * 2);
            cx.notify();
            *self.crumbs_scrolled_for.borrow_mut() = Some(path.to_owned());
        }
        for (index, crumb) in crumbs.into_iter().enumerate() {
            let Crumb {
                label,
                path: crumb_path,
                is_file,
            } = crumb;
            let slug = format!("{index}");
            let crumb_id = format!("panel.files.crumb.{slug}");
            let item = div()
                .id(SharedString::from(format!("files-crumb-{slug}")))
                .flex_shrink_0()
                .max_w(px(160.0))
                .px(px(CRUMB_PAD_PX));
            let item = if is_file {
                item.a11y_group(crumb_id, label.clone())
                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                    .text_color(fg)
            } else {
                let reveal_path = crumb_path.clone();
                item.a11y_button(crumb_id, label.clone())
                    .cursor_pointer()
                    .text_color(muted)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.reveal_folder(reveal_path.clone(), cx);
                    }))
            };
            row = row.child(
                item.child(
                    div()
                        .relative()
                        .top(px(-1.0))
                        .truncate()
                        .child(label.clone()),
                ),
            );
            if index < last {
                let menu_root = crumb_path;
                let open = self
                    .crumb_menu
                    .as_ref()
                    .is_some_and(|m| m.root == menu_root);
                row = row.child(
                    div()
                        .id(SharedString::from(format!("files-crumb-menu-{slug}")))
                        .a11y_button(
                            format!("panel.files.crumb-menu.{slug}"),
                            format!("Browse {label}"),
                        )
                        .flex_shrink_0()
                        .mx(px(2.0))
                        .w(px(16.0))
                        .h(px(20.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(4.0))
                        .cursor_pointer()
                        .when(open, |el| el.bg(active_bg))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                                cx.stop_propagation();
                                this.open_crumb_menu(menu_root.clone(), event.position, cx);
                            }),
                        )
                        .child(superhero_icon(
                            "superhero/chevron-right.svg",
                            12.0,
                            muted.opacity(0.6),
                        )),
                );
            }
        }
        // Fades at the edges that have more crumbs beyond them (`FileBreadcrumbs` mask).
        let offset = f32::from(self.crumb_scroll.offset().x);
        let reach = f32::from(self.crumb_scroll.max_offset().x);
        // The trail sits on the panel, so the edges fade into the card.
        let card = to_hsla(self.tokens.shell_card);
        let fade = |left: bool| {
            let (from, to) = (card, card.opacity(0.0));
            let el = div().absolute().top_0().bottom_0().w(px(CRUMB_FADE_PX));
            if left {
                el.left_0().bg(gpui_kit::linear_gradient(
                    90.0,
                    gpui_kit::linear_color_stop(from, 0.0),
                    gpui_kit::linear_color_stop(to, 1.0),
                ))
            } else {
                el.right_0().bg(gpui_kit::linear_gradient(
                    90.0,
                    gpui_kit::linear_color_stop(to, 0.0),
                    gpui_kit::linear_color_stop(from, 1.0),
                ))
            }
        };
        div()
            .relative()
            .flex_1()
            .min_w_0()
            .child(row)
            .when(offset < -0.5, |el| el.child(fade(true)))
            .when(reach + offset > 0.5, |el| el.child(fade(false)))
    }

    /// The folder contents menu of a breadcrumb (`BreadcrumbMenuContent`): Back to the parent,
    /// then the folder's folders and files; a file opens, a folder lists its own contents.
    fn render_crumb_menu(
        &self,
        current_path: &str,
        cx: &mut Context<'_, Self>,
    ) -> Option<gpui_kit::AnyElement> {
        let menu = self.crumb_menu.as_ref()?;
        let tokens = &self.tokens;
        let fg = to_hsla(tokens.popover_foreground);
        let muted = to_hsla(tokens.muted_foreground);
        let hover = conn_ui::chrome::MenuHighlight::new(tokens);
        let project = self.project_name();

        let row = |id: String, ax: String, icon: &'static str, label: String| {
            let group = SharedString::from(id);
            h_flex()
                .id(group.clone())
                .group(group.clone())
                .a11y_button(ax, label.clone())
                .items_center()
                .gap(px(8.0))
                .min_h(px(28.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .text_color(fg)
                .hover(move |s| hover.hover_style(s))
                .child(if file_icons::is_file_icon_asset(icon) {
                    file_icons::icon_img(icon, 14.0).into_any_element()
                } else {
                    superhero_icon(icon, 14.0, muted)
                        .group_hover(group, move |s| s.text_color(hover.fg))
                        .into_any_element()
                })
                .child(div().flex_1().min_w_0().truncate().child(label))
        };
        let status = |text: &str| {
            div()
                .px(px(8.0))
                .py(px(6.0))
                .text_size(px(UI_TEXT_PX))
                .line_height(px(UI_LINE_HEIGHT_PX))
                .text_color(muted)
                .child(text.to_owned())
        };

        let mut list = v_flex().gap(px(1.0));
        let parent = file_path::breadcrumb_parent(&menu.directory).filter(|parent| {
            menu.directory != menu.root
                && (menu.root.is_empty()
                    || *parent == menu.root
                    || parent.starts_with(&format!("{}/", menu.root)))
        });
        if let Some(parent) = parent {
            let label = format!("Back to {}", file_path::path_label(&parent, &project));
            list = list.child(
                row(
                    "files-crumb-menu-back".to_owned(),
                    "panel.files.crumb-menu.back".to_owned(),
                    "superhero/arrow-left.svg",
                    label,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.load_crumb_menu(parent.clone(), cx);
                })),
            );
            list = list.child(
                div()
                    .my(px(3.0))
                    .h(px(1.0))
                    .bg(to_hsla(tokens.shell_divider)),
            );
        }

        match &menu.load {
            MenuLoad::Loading => list = list.child(status("Loading folder\u{2026}")),
            MenuLoad::Failed => {
                let directory = menu.directory.clone();
                list = list.child(
                    row(
                        "files-crumb-menu-retry".to_owned(),
                        "panel.files.crumb-menu.retry".to_owned(),
                        "superhero/refresh.svg",
                        "Retry loading folder".to_owned(),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.load_crumb_menu(directory.clone(), cx);
                    })),
                );
            }
            MenuLoad::Ready(entries) => {
                let children = file_path::breadcrumb_children(entries, &menu.directory);
                if children.is_empty() {
                    list = list.child(status("This folder is empty."));
                }
                for child in children {
                    let is_dir = child.kind == ProjectEntryKind::Directory;
                    let current = !is_dir && child.path == current_path;
                    let icon = if is_dir {
                        file_icons::folder_icon(false, tokens.appearance).asset
                    } else {
                        file_icons::file_icon(&child.label, tokens.appearance).asset
                    };
                    let target = child.path.clone();
                    let mut item = row(
                        format!("files-crumb-menu-{}", child.path),
                        format!("panel.files.crumb-menu.{}", child.path),
                        icon,
                        child.label.clone(),
                    )
                    .when(child.ignored, |el| el.text_color(muted))
                    .when(current, |el| el.bg(to_hsla(tokens.shell_highlight)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if is_dir {
                            this.load_crumb_menu(target.clone(), cx);
                        } else {
                            this.crumb_menu = None;
                            cx.emit(FilesEvent::OpenFile(target.clone()));
                            cx.notify();
                        }
                    }));
                    if is_dir {
                        item =
                            item.child(superhero_icon("superhero/chevron-right.svg", 12.0, muted));
                    }
                    list = list.child(item);
                }
            }
        }

        let card = v_flex()
            .id("files-crumb-menu")
            .a11y(
                gpui_kit::Role::Menu,
                "panel.files.crumb-menu",
                "Folder contents",
            )
            .w(px(260.0))
            .max_h(px(360.0))
            .overflow_y_scroll()
            .p(px(4.0))
            .rounded(px(12.0))
            .bg(to_hsla(tokens.popover))
            .border_1()
            .border_color(to_hsla(tokens.foreground.with_alpha(0.08)))
            .shadow(vec![conn_ui::chrome::dropdown_glass_shadow(tokens)])
            .floating_surface()
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.crumb_menu = None;
                cx.notify();
            }))
            .child(list);
        Some(
            deferred(
                anchored()
                    .position(menu.position + gpui_kit::point(px(-8.0), px(14.0)))
                    .child(card),
            )
            .with_priority(7)
            .into_any_element(),
        )
    }
}

/// `text-xs` (12px / 16px), as the tree's status lines in `FileBrowserPanel`.
const STATUS_TEXT_PX: f32 = 12.0;
const STATUS_LINE_HEIGHT_PX: f32 = 16.0;

/// A tree status line: `px-3 text-xs text-muted-foreground`, `py-1` while loading and `py-4`
/// when nothing matches.
/// A tree status line's row: as tall as a tree row, its text where a top-level row's name
/// starts and the size of the rows' text. A long message wraps and grows the row.
fn tree_status_row() -> gpui_kit::Div {
    h_flex()
        .w_full()
        .flex_shrink_0()
        .min_h(px(TREE_ROW_HEIGHT_PX))
        .items_center()
        .pl(px(TREE_STATUS_INDENT_PX))
        .pr(px(8.0))
        .text_size(px(UI_TEXT_PX))
        .line_height(px(UI_LINE_HEIGHT_PX))
}

fn tree_status(text: &str, color: gpui_kit::Hsla) -> impl IntoElement {
    tree_status_row()
        .id("files-tree-status")
        .test_support()
        .text_color(color)
        .child(text.to_owned())
}

fn muted_message(text: &str, color: gpui_kit::Hsla) -> impl IntoElement {
    div()
        .px(px(12.0))
        .py(px(10.0))
        .text_size(px(UI_TEXT_PX))
        .line_height(px(UI_LINE_HEIGHT_PX))
        .text_color(color)
        .child(text.to_owned())
}

fn mono_font_family(cx: &App) -> SharedString {
    use gpui_kit::component::ActiveTheme as _;
    cx.theme().mono_font_family.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::TestAppContext;
    use gpui_kit::test::TestWindowExt as _;

    #[cfg(feature = "zed-files")]
    #[gpui_kit::test]
    fn php_preview_opens_in_zed_and_reveals_the_requested_line(cx: &mut TestAppContext) {
        if !crate::zed_preview::enabled() {
            return;
        }
        let (done, mut reply) = tokio::sync::oneshot::channel();
        let (window, files) = cx.update(|cx| {
            gpui_kit::init(cx);
            crate::zed_preview::init(cx);
            let tokens = Tokens::derive(&conn_theme::theme_by_id("dark-ocean").unwrap());
            gpui_kit::open_window(Default::default(), cx, |window, cx| {
                cx.new(|cx| {
                    let mut files = FilesPanel::new(tokens, None, window, cx);
                    files.showing_preview = true;
                    files.preview = PreviewState::Loaded {
                        path: "routes/web.php".into(),
                        raw_contents: "<?php\nclass Example {}\n".into(),
                        truncated: false,
                    };
                    files.reveal = Some(PendingReveal {
                        lines: SourceLines {
                            start_line: 2,
                            end_line: 2,
                        },
                        excerpt: Some("class Example {}".into()),
                        done,
                    });
                    files
                })
            })
            .unwrap()
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(files.read(cx).zed.is_some());
            assert!(reply.try_recv().unwrap().is_ok());
            assert!(files.read(cx).selected_source(cx).is_none());
        })
        .unwrap();
    }

    #[gpui_kit::test]
    fn open_files_share_the_right_hand_explorer(cx: &mut TestAppContext) {
        use gpui_kit::test::TestQueryExt as _;
        let (window, files) = cx.update(|cx| {
            gpui_kit::init(cx);
            let tokens = Tokens::derive(&conn_theme::theme_by_id("dark-ocean").unwrap());
            let (window, files) = gpui_kit::open_window(Default::default(), cx, |window, cx| {
                cx.new(|cx| {
                    let mut files = FilesPanel::new(tokens, None, window, cx);
                    files.workspace_root = Some("/project".into());
                    files.tree.set_directory_entries(
                        "",
                        vec![conn_contract::ProjectEntry {
                            path: "second.txt".into(),
                            kind: ProjectEntryKind::File,
                            ignored: None,
                        }],
                    );
                    files.show_preview("first.txt".into(), cx);
                    files
                })
            })
            .unwrap();
            cx.subscribe(&files, |files, event: &FilesEvent, cx| {
                if let FilesEvent::OpenFile(path) = event {
                    files.update(cx, |panel, cx| panel.show_preview(path.clone(), cx));
                }
            })
            .detach();
            (window, files)
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            let editor = window.find("file-preview-viewport").bounds();
            let tree = window.find("files-navigator").bounds();
            assert_eq!(editor.right(), tree.left());
            assert_eq!(editor.top(), tree.top());
            window.click("tree-row-second.txt", cx);
        })
        .unwrap();
        cx.run_until_parked();
        cx.update_window(window, |_, window, cx| {
            assert_eq!(files.read(cx).preview.path(), Some("second.txt"));
            let tree = window.find("files-navigator").bounds();
            let handle = window.find("files-navigator-resize").bounds().center();
            window.drag(handle, handle + gpui_kit::point(px(48.), px(0.)), cx);
            let resized = window.find("files-navigator").bounds();
            assert!(resized.size.width < tree.size.width);
            window.click("files-toggle-navigator", cx);
            assert!(window.try_find_by_label("Show file explorer").is_some());
            assert_eq!(
                window.find("file-preview-viewport").bounds().right(),
                tree.right()
            );
            window.click("files-toggle-navigator", cx);
            assert_eq!(window.find("files-navigator").bounds(), resized);
            assert_eq!(files.read(cx).preview.path(), Some("second.txt"));
            files.update(cx, |files, cx| files.show_tree(cx));
            window.render_frame(cx);
            assert_eq!(window.find("files-tree-scroll").bounds().left(), px(0.));
        })
        .unwrap();
    }

    /// Opens a Files panel in the tree view on `root`, with `setup` run on it first.
    fn tree_panel(
        cx: &mut TestAppContext,
        beside_file: bool,
        setup: impl FnOnce(&mut FilesPanel) + 'static,
    ) -> gpui_kit::AnyWindowHandle {
        cx.update(|cx| {
            gpui_kit::init(cx);
            let tokens = Tokens::derive(&conn_theme::theme_by_id("dark-ocean").unwrap());
            gpui_kit::open_window(Default::default(), cx, |window, cx| {
                cx.new(|cx| {
                    let mut files = FilesPanel::new(tokens, None, window, cx);
                    files.workspace_root = Some("/project".into());
                    setup(&mut files);
                    if beside_file {
                        files.show_preview("open.txt".into(), cx);
                    }
                    files
                })
            })
            .unwrap()
            .0
        })
    }

    fn file_entry(path: &str) -> conn_contract::ProjectEntry {
        conn_contract::ProjectEntry {
            path: path.into(),
            kind: ProjectEntryKind::File,
            ignored: None,
        }
    }

    /// Every tree status line is a 28px row at the left edge of a top-level row, with the text
    /// at 29px: indent 8 + 16px slot + 5px gap.
    #[gpui_kit::test]
    fn tree_status_lines_sit_where_a_top_level_file_name_sits(cx: &mut TestAppContext) {
        assert_eq!(TREE_STATUS_INDENT_PX, 29.0);
        // A file row, for the alignment to compare against.
        let window = tree_panel(cx, false, |files| {
            files
                .tree
                .set_directory_entries("", vec![file_entry("a.txt")]);
        });
        let row = cx
            .update_window(window, |_, window, cx| {
                window.render_frame(cx);
                window.find("tree-row-a.txt").bounds()
            })
            .unwrap();
        assert_eq!(row.size.height, px(TREE_ROW_HEIGHT_PX));

        type Setup = Box<dyn FnOnce(&mut FilesPanel)>;
        let states: Vec<(&str, &str, Setup)> = vec![
            (
                "files-tree-status",
                "loading",
                Box::new(|f| f.tree.mark_loading("")),
            ),
            (
                "files-tree-status",
                "empty",
                Box::new(|f| f.tree.set_directory_entries("", vec![])),
            ),
            (
                "files-tree-status",
                "no matches",
                Box::new(|f| {
                    f.tree.set_directory_entries("", vec![file_entry("a.txt")]);
                    f.tree.set_query("zzz".into());
                    f.tree.set_search_results(&[]);
                }),
            ),
            (
                "files-tree-error",
                "error",
                Box::new(|f| f.tree_error = Some("Could not read the folder.".into())),
            ),
        ];
        for (id, name, setup) in states {
            let window = tree_panel(cx, false, setup);
            cx.update_window(window, |_, window, cx| {
                window.render_frame(cx);
                let status = window.find(id).bounds();
                assert_eq!(status.size.height, px(TREE_ROW_HEIGHT_PX), "{name}");
                assert_eq!(status.origin, row.origin, "{name}");
                assert_eq!(status.size.width, row.size.width, "{name}");
            })
            .unwrap();
        }
    }

    /// The explorer column beside an open file has no divider under its toolbar and no padding
    /// above its tree, so its first row sits right under the toolbar. The tree view keeps both.
    #[gpui_kit::test]
    fn the_explorer_beside_a_file_has_no_toolbar_divider_and_no_tree_top_padding(
        cx: &mut TestAppContext,
    ) {
        let setup = |files: &mut FilesPanel| {
            files
                .tree
                .set_directory_entries("", vec![file_entry("a.txt")]);
        };
        let first_row_gap = |cx: &mut TestAppContext, beside_file: bool| {
            let window = tree_panel(cx, beside_file, setup);
            cx.update_window(window, |_, window, cx| {
                window.render_frame(cx);
                let scroll = window.find("files-tree-scroll").bounds();
                let row = window.find("tree-row-a.txt").bounds();
                row.top() - scroll.top()
            })
            .unwrap()
        };
        assert_eq!(first_row_gap(cx, true), px(0.));
        assert_eq!(first_row_gap(cx, false), px(TOOLBAR_PAD_PX));
    }

    /// The path sits straight on the panel: no "Back to files" button, no pill around the
    /// trail, and a 4px inset.
    #[gpui_kit::test]
    fn the_path_subheader_has_no_back_button_or_pill(cx: &mut TestAppContext) {
        use gpui_kit::test::TestQueryExt as _;
        let window = tree_panel(cx, true, |files| {
            files
                .tree
                .set_directory_entries("", vec![file_entry("a.txt")]);
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find_by_label("Back to files").is_none());
            let crumbs = window.find("files-breadcrumbs").bounds();
            // 8px toolbar padding + the 4px inset.
            assert_eq!(crumbs.left(), px(TOOLBAR_PAD_PX + PATH_INSET_PX));
        })
        .unwrap();
    }

    /// What one panel of a screenshot shows.
    #[cfg(target_os = "macos")]
    #[derive(Clone, Copy)]
    enum Shot {
        Rows,
        Loading,
        Empty,
        NoMatches,
        Error,
        OpenFile,
    }

    #[cfg(target_os = "macos")]
    impl Shot {
        fn set_up(self, files: &mut FilesPanel) {
            files.workspace_root = Some("/Users/nckrtl/apps/conn".into());
            let entries = || {
                vec![
                    conn_contract::ProjectEntry {
                        path: "crates".into(),
                        kind: ProjectEntryKind::Directory,
                        ignored: None,
                    },
                    file_entry("Cargo.toml"),
                    file_entry("README.md"),
                ]
            };
            match self {
                Self::Rows | Self::OpenFile => files.tree.set_directory_entries("", entries()),
                Self::Loading => files.tree.mark_loading(""),
                Self::Empty => files.tree.set_directory_entries("", vec![]),
                Self::NoMatches => {
                    files.tree.set_directory_entries("", entries());
                    files.tree.set_query("zzz".into());
                    files.tree.set_search_results(&[]);
                }
                Self::Error => files.tree_error = Some("Could not read the folder.".into()),
            }
            if matches!(self, Self::OpenFile) {
                files.showing_preview = true;
                files.preview = PreviewState::Loaded {
                    path: "crates/conn-app/src/panels/README.md".into(),
                    raw_contents: "# Panels\n\nThe Files panel lives here.\n".into(),
                    truncated: false,
                };
            }
        }
    }

    /// Panels side by side on the card colour, for a screenshot.
    #[cfg(target_os = "macos")]
    struct ShotRow {
        panels: Vec<Entity<FilesPanel>>,
        bg: gpui_kit::Hsla,
    }

    #[cfg(target_os = "macos")]
    impl gpui_kit::Render for ShotRow {
        fn render(&mut self, _: &mut Window, _: &mut Context<'_, Self>) -> impl IntoElement {
            h_flex()
                .size_full()
                .bg(self.bg)
                .children(self.panels.iter().map(|panel| {
                    div()
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .border_r_1()
                        .border_color(gpui_kit::black().opacity(0.25))
                        .child(panel.clone())
                }))
        }
    }

    /// Renders the Files panel offscreen in Dark Ocean and Light: the tree status lines next to
    /// a file row, and the explorer and path subheader beside an open file. It opens no window
    /// on screen and takes no focus.
    ///
    /// `CONN_FILES_SHOTS_DIR=<dir> cargo test -p conn-panel-files render_files_tweaks_screenshots -- --ignored`
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "writes PNGs; set CONN_FILES_SHOTS_DIR"]
    fn render_files_tweaks_screenshots() {
        use gpui_kit::{AppContext as _, Bounds, Point, WindowBounds, WindowOptions, size};
        let Some(dir) = std::env::var_os("CONN_FILES_SHOTS_DIR") else {
            return;
        };
        let dir = std::path::Path::new(&dir);
        std::fs::create_dir_all(dir).expect("an output folder");
        let mut ctx = gpui_kit::HeadlessAppContext::with_platform(
            // `current_platform(true)` needs the main thread, which libtest does not give a test.
            std::sync::Arc::new(gpui_apple::AppleTextSystem::new()),
            std::sync::Arc::new(()),
            gpui_kit::platform::current_headless_renderer,
        );
        let scenes: [(&str, f32, f32, &[Shot]); 3] = [
            (
                "status",
                1500.0,
                120.0,
                &[
                    Shot::Rows,
                    Shot::Loading,
                    Shot::Empty,
                    Shot::NoMatches,
                    Shot::Error,
                ],
            ),
            ("explorer", 760.0, 360.0, &[Shot::OpenFile]),
            ("breadcrumb", 420.0, 140.0, &[Shot::OpenFile]),
        ];
        for (theme_id, theme_label) in [("dark-ocean", "dark"), ("t3-code-light", "light")] {
            for (name, width, height, shots) in scenes {
                let theme = conn_theme::theme_by_id(theme_id).expect("a built-in theme");
                let tokens = Tokens::derive(&theme);
                let (window, _root) = ctx.update(|cx| {
                    gpui_kit::init(cx);
                    conn_ui::theme::apply_kit_theme(&tokens, cx);
                    gpui_kit::open_window(
                        WindowOptions {
                            window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                                Point::default(),
                                size(px(width), px(height)),
                            ))),
                            focus: false,
                            show: false,
                            ..Default::default()
                        },
                        cx,
                        |window, cx| {
                            let panels = shots
                                .iter()
                                .map(|shot| {
                                    cx.new(|cx| {
                                        let mut files =
                                            FilesPanel::new(tokens.clone(), None, window, cx);
                                        shot.set_up(&mut files);
                                        files
                                    })
                                })
                                .collect();
                            let bg = to_hsla(tokens.shell_card);
                            cx.new(|_| ShotRow { panels, bg })
                        },
                    )
                    .expect("a window")
                });
                for _ in 0..4 {
                    ctx.update_window(window, |_, w, c| w.render_frame(c))
                        .expect("a frame");
                    ctx.run_until_parked();
                }
                let image = ctx.capture_screenshot(window).expect("a screenshot");
                image
                    .save(dir.join(format!("{name}-{theme_label}.png")))
                    .expect("a saved PNG");
            }
        }
    }

    fn open_panel(
        cx: &mut TestAppContext,
        path: &str,
        contents: &str,
    ) -> (gpui_kit::AnyWindowHandle, Entity<FilesPanel>) {
        let (path, contents) = (path.to_owned(), contents.to_owned());
        cx.update(|cx| {
            gpui_kit::init(cx);
            let tokens = Tokens::derive(&conn_theme::theme_by_id("dark-ocean").unwrap());
            gpui_kit::open_window(Default::default(), cx, |window, cx| {
                cx.new(|cx| {
                    let mut files = FilesPanel::new(tokens, None, window, cx);
                    files.showing_preview = true;
                    files.preview = PreviewState::Loaded {
                        path,
                        raw_contents: contents,
                        truncated: false,
                    };
                    files
                })
            })
            .unwrap()
        })
    }

    /// Where the source editor, and so line 1, starts.
    fn editor_top(files: &Entity<FilesPanel>, cx: &gpui_kit::App) -> gpui_kit::Pixels {
        let editor = files.read(cx).editor.clone().expect("a source editor");
        editor.read(cx).input_bounds().top()
    }

    fn loaded(path: &str, contents: &str) -> PreviewState {
        PreviewState::Loaded {
            path: path.into(),
            raw_contents: contents.into(),
            truncated: false,
        }
    }

    #[gpui_kit::test]
    fn markdown_view_switch_stays_available_while_scrolling(cx: &mut TestAppContext) {
        use gpui_kit::test::TestQueryExt as _;
        let (window, files) = open_panel(
            cx,
            "AGENTS.md",
            &"# Build instructions\n\nRun **tests** before shipping.\n\n".repeat(80),
        );
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find_by_label("Preview Markdown").is_some());
            window.click("files.preview-render", cx);
            assert!(window.try_find_by_label("Show source").is_some());
            let group = window.find("files-file-controls").bounds();
            let document = window.find("file-preview-viewport").bounds();
            // Floats inside the editor's top-right corner (`right-2 top-2`), like the Terminal.
            assert!(group.top() >= document.top());
            assert_eq!(group.right(), document.right() - px(TOOLBAR_PAD_PX));
            window.scroll(
                "file-preview-viewport",
                gpui_kit::ScrollDelta::Pixels(gpui_kit::point(px(0.), px(-250.))),
                cx,
            );
            assert!(files.read(cx).preview_scroll.offset().y < px(0.));
            assert_eq!(window.find("files-file-controls").bounds(), group);
            window.click("files.preview-render", cx);
            assert!(window.try_find_by_label("Preview Markdown").is_some());
            assert!(!files.read(cx).render_preview);
            assert!(files.read(cx).editor.is_some());
        })
        .unwrap();
    }

    /// The controls float over the editor's top-right corner as round icon-only buttons: they
    /// take no row, so line 1 starts at the same height as in any other file.
    #[gpui_kit::test]
    fn file_controls_float_without_shifting_the_editor(cx: &mut TestAppContext) {
        use gpui_kit::test::TestQueryExt as _;
        let (md_window, md_files) = open_panel(cx, "AGENTS.md", "@AGENTS.md\n\n");
        let (md_editor, md_viewport, group) = cx
            .update_window(md_window, |_, window, cx| {
                window.render_frame(cx);
                let group = window.find("files-file-controls").bounds();
                let viewport = window.find("file-preview-viewport").bounds();
                for label in [
                    "Preview Markdown",
                    "Enable word wrap",
                    "Copy contents",
                    "More actions",
                ] {
                    let button = window.find_by_label(label).bounds();
                    assert_eq!(button.size.width, button.size.height, "{label} is round");
                    // Inside the file, in the floating group: not in the panel's top toolbar.
                    assert!(
                        group.contains(&button.origin) && button.top() >= viewport.top(),
                        "{label}"
                    );
                }
                // The old text pill, the "Open in" button and its chevron are gone.
                for label in ["Open in Cursor", "More ways to open"] {
                    assert!(window.try_find_by_label(label).is_none(), "{label}");
                }
                (
                    editor_top(&md_files, cx),
                    window.find("file-preview-viewport").bounds(),
                    window.find("files-file-controls").bounds(),
                )
            })
            .unwrap();
        // Floats 8px from the editor's top and right edges and takes no row.
        assert_eq!(group.top(), md_viewport.top() + px(8.0));
        assert_eq!(group.right(), md_viewport.right() - px(8.0));

        let (rs_window, rs_files) = open_panel(cx, "main.rs", "fn main() {}\n");
        let (rs_editor, rs_viewport) = cx
            .update_window(rs_window, |_, window, cx| {
                window.render_frame(cx);
                // The eye shows on Markdown only; the rest of the group is on every file.
                assert!(window.try_find_by_label("Preview Markdown").is_none());
                for label in ["Enable word wrap", "Copy contents", "More actions"] {
                    assert!(window.try_find_by_label(label).is_some(), "{label}");
                }
                (
                    editor_top(&rs_files, cx),
                    window.find("file-preview-viewport").bounds(),
                )
            })
            .unwrap();
        // Line 1 sits at the same offset from the editor's top in Markdown and Rust files.
        assert_eq!(md_editor - md_viewport.top(), rs_editor - rs_viewport.top());

        // Clicking still toggles the preview.
        cx.update_window(md_window, |_, window, cx| {
            assert!(!md_files.read(cx).render_preview);
            window.click("files.preview-render", cx);
            assert!(md_files.read(cx).render_preview);
            assert!(window.try_find_by_label("Show source").is_some());
            window.click("files.preview-render", cx);
            assert!(!md_files.read(cx).render_preview);
            assert!(window.try_find_by_label("Preview Markdown").is_some());
        })
        .unwrap();
    }

    /// Word wrap and Markdown preview belong to the user, not to a file: they carry over to
    /// the next file and, saved to disk, to the next run.
    #[gpui_kit::test]
    fn markdown_preview_and_word_wrap_are_global_and_saved(cx: &mut TestAppContext) {
        use gpui_kit::test::TestQueryExt as _;
        let saved =
            std::env::temp_dir().join(format!("conn-files-view-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&saved);
        let (window, files) = open_panel(cx, "a.md", "# A\n");
        cx.update_window(window, |_, window, cx| {
            files.update(cx, |files, _| files.prefs_path = Some(saved.clone()));
            window.render_frame(cx);
            assert!(!files.read(cx).render_preview);
            window.click("files.preview-render", cx);
            assert!(files.read(cx).render_preview);

            // Another Markdown file opens in preview; a Rust file has no preview to carry.
            files.update(cx, |files, cx| files.present(loaded("b.md", "# B\n"), cx));
            assert!(files.read(cx).render_preview);
            files.update(cx, |files, cx| {
                files.present(loaded("main.rs", "fn main() {}\n"), cx)
            });
            window.render_frame(cx);
            assert!(window.try_find_by_label("Preview Markdown").is_none());
            files.update(cx, |files, cx| files.present(loaded("c.md", "# C\n"), cx));
            window.render_frame(cx);
            assert!(files.read(cx).render_preview);
            assert!(window.try_find_by_label("Show source").is_some());

            // Word wrap applies to every file the same way.
            files.update(cx, |files, cx| {
                files.present(loaded("main.rs", "fn main() {}\n"), cx)
            });
            window.render_frame(cx);
            assert!(!files.read(cx).prefs.word_wrap);
            window.click("files-preview-wrap-btn", cx);
            assert!(files.read(cx).prefs.word_wrap);
            files.update(cx, |files, cx| {
                files.present(loaded("lib.rs", "pub fn f() {}\n"), cx)
            });
            window.render_frame(cx);
            assert!(files.read(cx).prefs.word_wrap);
            assert!(window.try_find_by_label("Disable word wrap").is_some());
        })
        .unwrap();

        // A fresh panel (the next run) reads both choices back.
        let (window, restarted) = open_panel(cx, "d.md", "# D\n");
        cx.update_window(window, |_, _, cx| {
            restarted.update(cx, |files, cx| {
                files.prefs_path = Some(saved.clone());
                files.reload_prefs();
                assert!(files.prefs.word_wrap && files.prefs.markdown_preview);
                files.present(loaded("e.md", "# E\n"), cx);
                assert!(files.render_preview);
            });
        })
        .unwrap();
        let _ = std::fs::remove_file(&saved);
    }

    /// "More actions" opens the file actions; Cursor is not among them.
    #[gpui_kit::test]
    fn more_actions_menu_has_no_cursor(cx: &mut TestAppContext) {
        use gpui_kit::test::TestQueryExt as _;
        let root = std::env::temp_dir().join(format!("conn-files-menu-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("notes.md"), "# Notes\n").unwrap();
        let (window, files) = open_panel(cx, "notes.md", "# Notes\n");
        cx.update_window(window, |_, window, cx| {
            files.update(cx, |files, _| {
                files.workspace_root = Some(root.to_string_lossy().into_owned());
            });
            window.render_frame(cx);
            window.click("files-preview-more-btn", cx);
            window.render_frame(cx);
            for label in [
                "Open",
                "Reveal in Finder",
                "Open with VS Code",
                "Copy relative path",
                "Add to chat",
            ] {
                assert!(window.try_find_by_label(label).is_some(), "{label}");
            }
            assert!(window.try_find_by_label("Open with Cursor").is_none());
            assert!(window.try_find_by_label("Open in Cursor").is_none());
        })
        .unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[gpui_kit::test]
    fn walkthrough_highlight_preserves_selection_and_rejects_stale_lines(cx: &mut TestAppContext) {
        let (window, files) = cx.update(|cx| {
            gpui_kit::init(cx);
            let tokens = Tokens::derive(&conn_theme::theme_by_id("dark-ocean").unwrap());
            gpui_kit::open_window(Default::default(), cx, |window, cx| {
                cx.new(|cx| {
                    let mut files = FilesPanel::new(tokens, None, window, cx);
                    files.showing_preview = true;
                    files.preview = PreviewState::Loaded {
                        path: "docs/first.txt".into(),
                        raw_contents: "first\nsecond\nthird".into(),
                        truncated: false,
                    };
                    files
                })
            })
            .unwrap()
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert!(files.read(cx).selected_source(cx).is_none());
            let editor = files.read(cx).editor.clone().unwrap();
            editor.update(cx, |e, cx| e.set_selected_range(6..12, cx));
            for (excerpt, matches) in [("third", true), ("changed", false)] {
                let (done, mut reply) = tokio::sync::oneshot::channel();
                files.update(cx, |p, cx| {
                    p.reveal = Some(PendingReveal {
                        lines: SourceLines {
                            start_line: 3,
                            end_line: 3,
                        },
                        excerpt: Some(excerpt.into()),
                        done,
                    });
                    cx.notify();
                });
                window.render_frame(cx);
                assert_eq!(reply.try_recv().unwrap().is_ok(), matches);
                assert_eq!(files.read(cx).selected_source(cx).unwrap().text, "second");
            }
            assert_eq!(
                files.read(cx).highlight.as_ref().unwrap().get_ranges(cx),
                vec![13..18]
            );
            // A second link into the open file moves the tint instead of adding one.
            let previous = files.read(cx).highlight.clone().unwrap();
            let (done, mut reply) = tokio::sync::oneshot::channel();
            files.update(cx, |p, cx| {
                p.reveal = Some(PendingReveal {
                    lines: SourceLines {
                        start_line: 1,
                        end_line: 2,
                    },
                    excerpt: None,
                    done,
                });
                cx.notify();
            });
            window.render_frame(cx);
            assert!(reply.try_recv().unwrap().is_ok());
            assert!(previous.get_ranges(cx).is_empty());
            assert_eq!(
                files.read(cx).highlight.as_ref().unwrap().get_ranges(cx),
                vec![0..12]
            );
            let (done, mut reply) = tokio::sync::oneshot::channel();
            files.update(cx, |p, cx| {
                p.pending_path = Some("docs/other.txt".into());
                p.reveal = Some(PendingReveal {
                    lines: SourceLines {
                        start_line: 2,
                        end_line: 2,
                    },
                    excerpt: Some("new definition".into()),
                    done,
                });
                cx.notify();
            });
            window.render_frame(cx);
            assert!(matches!(
                reply.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ));
            assert_eq!(files.read(cx).held_file(), Some("docs/first.txt"));
            assert_eq!(
                files.read(cx).selected_source(cx).unwrap().path,
                "docs/first.txt"
            );
            files.update(cx, |p, cx| {
                let path = p.pending_path.take().unwrap();
                p.present(
                    PreviewState::Loaded {
                        path,
                        raw_contents: "first\nnew definition".into(),
                        truncated: false,
                    },
                    cx,
                );
            });
            window.render_frame(cx);
            let destination = files.read(cx).editor.as_ref().unwrap().read(cx);
            assert!(destination.line_height().is_some());
            window.render_frame(cx);
            assert!(reply.try_recv().unwrap().is_ok());
            files.update(cx, |p, cx| p.reset_preview(cx));
            assert!(files.read(cx).selected_source(cx).is_none());
        })
        .unwrap();
    }
}

#[cfg(test)]
mod preview_image_tests {
    use super::*;

    fn encode(picture: &image::RgbaImage, format: image::ImageFormat) -> Vec<u8> {
        let mut bytes = Vec::new();
        picture
            .write_to(&mut std::io::Cursor::new(&mut bytes), format)
            .expect("encode");
        bytes
    }

    /// A still picture past 4K is kept at 4K's pixel count, aspect intact; a smaller one keeps
    /// its size; an animated GIF keeps every frame.
    #[gpui_kit::test]
    fn previews_cap_huge_stills_and_keep_animation(cx: &mut gpui_kit::TestAppContext) {
        let svg = cx.update(|cx| cx.svg_renderer());
        let huge = encode(&image::RgbaImage::new(5120, 2880), image::ImageFormat::Png);
        let image = decode_preview_image(ImageFormat::Png, huge, svg.clone()).expect("decodes");
        let size = image.size(0);
        let (w, h) = (size.width.0 as u64, size.height.0 as u64);
        assert!(w * h <= MAX_PREVIEW_PIXELS, "{w}×{h}");
        assert_eq!((w, h), (3840, 2160));

        let small = encode(&image::RgbaImage::new(800, 600), image::ImageFormat::Png);
        let image = decode_preview_image(ImageFormat::Png, small, svg.clone()).expect("decodes");
        assert_eq!((image.size(0).width.0, image.size(0).height.0), (800, 600));

        let mut gif = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
            for shade in [0_u8, 255] {
                let frame = image::RgbaImage::from_pixel(4, 4, image::Rgba([shade, 0, 0, 255]));
                encoder
                    .encode_frame(image::Frame::new(frame))
                    .expect("gif frame");
            }
        }
        let image = decode_preview_image(ImageFormat::Gif, gif, svg).expect("decodes");
        assert_eq!(image.frame_count(), 2, "an animated GIF still animates");
    }
}
