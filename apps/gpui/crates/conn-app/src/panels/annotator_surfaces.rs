//! Publishes ConnApp's active offscreen CEF surfaces to Annotator (`~/.annotator/surfaces/<pid>.json`)
//! and serves authenticated `POST /hit-test` requests over loopback so Annotator can highlight
//! and annotate individual DOM elements inside CEF surfaces while keeping ConnApp's desktop
//! window context.
//!
//! Contract: `annotator/apps/mac/docs/surfaces.md`.

use std::collections::HashMap;
use std::fmt;
use std::fs::File;
use std::future::Future;
use std::io::{self, Read as _, Write as _};
use std::net::{Ipv4Addr, TcpListener as StdTcpListener};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use conn_web::CdpHandle;
use gpui_kit::{Bounds, Pixels, Window};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};

use crate::screen_anchor::{ScreenRect, window_screen_geometry};

/// Minimum surface dimension accepted by Annotator's manifest contract (`2 × 2` pt).
const MIN_SURFACE_SIZE_PT: f64 = 2.0;
/// Maximum serialized manifest size allowed by `surfaces.md` (256 KiB).
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
/// Maximum HTTP hit-test response body allowed by `surfaces.md` (64 KiB).
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
/// Cap on HTTP request head bytes for `POST /hit-test`.
const MAX_HEAD_BYTES: usize = 16 * 1024;
/// Cap on HTTP request body bytes for `POST /hit-test`.
const MAX_BODY_BYTES: usize = 16 * 1024;
/// Socket read timeout for local loopback requests.
const READ_TIMEOUT: Duration = Duration::from_millis(250);
/// Hard budget for in-process CDP DOM hit-testing (safely inside Annotator's 150 ms deadline).
const HIT_TEST_TIMEOUT: Duration = Duration::from_millis(120);

/// Rectangle in logical points (`CoreGraphics` top-left screen points for manifests, or
/// surface-local CSS points when paired with `"frameCoordinateSpace": "surface"`).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct SurfaceFrame {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

impl SurfaceFrame {
    #[must_use]
    fn is_finite_and_at_least(&self, min_size: f64) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width >= min_size
            && self.height >= min_size
    }

    #[must_use]
    pub(crate) fn rounded(&self) -> Self {
        Self {
            x: round_coord(self.x),
            y: round_coord(self.y),
            width: round_coord(self.width),
            height: round_coord(self.height),
        }
    }
}

fn round_coord(value: f64) -> f64 {
    let rounded = value.round();
    if rounded == 0.0 { 0.0 } else { rounded }
}

/// Converts a GPUI window-local rect `(x, y, width, height)` (top-left origin, points) into
/// global macOS CoreGraphics / Accessibility top-left screen coordinates, clipped to the window's
/// content view. Returns `None` when coordinates are non-finite or the clipped rect is smaller
/// than `2 × 2` pt.
#[must_use]
pub(crate) fn local_rect_to_global_top_left(
    content_view: ScreenRect,
    primary_screen_height: f64,
    local: (f32, f32, f32, f32),
) -> Option<SurfaceFrame> {
    let (lx, ly, lw, lh) = (
        f64::from(local.0),
        f64::from(local.1),
        f64::from(local.2),
        f64::from(local.3),
    );
    let finite = [
        content_view.x,
        content_view.y,
        content_view.width,
        content_view.height,
        primary_screen_height,
        lx,
        ly,
        lw,
        lh,
    ]
    .iter()
    .all(|v| v.is_finite());
    if !finite
        || content_view.width <= 0.0
        || content_view.height <= 0.0
        || primary_screen_height <= 0.0
    {
        return None;
    }

    let left = lx.max(0.0);
    let top = ly.max(0.0);
    let right = (lx + lw).min(content_view.width);
    let bottom = (ly + lh).min(content_view.height);
    let width = right - left;
    let height = bottom - top;
    if width < MIN_SURFACE_SIZE_PT || height < MIN_SURFACE_SIZE_PT {
        return None;
    }

    // `content_view` is in AppKit global screen coordinates (origin bottom-left of primary
    // display, `y` up). Its top edge in AppKit is `content_view.y + content_view.height`, which
    // flips to CoreGraphics top-left `y` via `primary_screen_height - top_appkit`.
    let view_top_cg = primary_screen_height - (content_view.y + content_view.height);
    let frame = SurfaceFrame {
        x: content_view.x + left,
        y: view_top_cg + top,
        width,
        height,
    };
    frame
        .is_finite_and_at_least(MIN_SURFACE_SIZE_PT)
        .then_some(frame)
}

/// Computes the global top-left screen frame and optional `CGWindowID` for a GPUI window-local
/// `Bounds<Pixels>`.
#[must_use]
pub(crate) fn window_surface_frame(
    window: &Window,
    bounds: Bounds<Pixels>,
) -> Option<(Option<u32>, SurfaceFrame)> {
    let geometry = window_screen_geometry(window)?;
    let frame = local_rect_to_global_top_left(
        geometry.content_view,
        geometry.primary_screen_height,
        (
            f32::from(bounds.origin.x),
            f32::from(bounds.origin.y),
            f32::from(bounds.size.width),
            f32::from(bounds.size.height),
        ),
    )?;
    Some((geometry.window_id, frame))
}

/// DOM element hit-test response matching Annotator's `surfaces.md` schema.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HitTestResult {
    pub(crate) tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) element_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) classes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) a11y_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) component: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) url: Option<String>,
    pub(crate) frame_coordinate_space: String,
    pub(crate) frame: SurfaceFrame,
}

impl HitTestResult {
    fn normalized(mut self) -> Option<Self> {
        let tag = self.tag.trim().to_ascii_lowercase();
        if tag.is_empty() || !self.frame.is_finite_and_at_least(0.5) {
            return None;
        }
        self.tag = tag;
        if self.frame_coordinate_space.trim().is_empty() {
            self.frame_coordinate_space = "surface".to_owned();
        }
        Some(self)
    }
}

/// Asynchronous future returned by [`SurfaceHitTester::hit_test`].
pub(crate) type HitTestFuture = Pin<Box<dyn Future<Output = Option<HitTestResult>> + Send>>;

/// Backend queried by `POST /hit-test` for a registered offscreen surface.
pub(crate) trait SurfaceHitTester: fmt::Debug + Send + Sync {
    fn hit_test(&self, local_x: f64, local_y: f64) -> HitTestFuture;
}

/// Live CDP-backed [`SurfaceHitTester`] evaluating a concise DOM hit-tester via
/// `Runtime.evaluate(returnByValue: true)` on a [`conn_web::BrowserView`].
#[derive(Clone, Debug)]
struct CdpHitTester {
    cdp: CdpHandle,
}

impl SurfaceHitTester for CdpHitTester {
    fn hit_test(&self, local_x: f64, local_y: f64) -> HitTestFuture {
        let cdp = self.cdp.clone();
        Box::pin(async move {
            if !local_x.is_finite() || !local_y.is_finite() {
                return None;
            }
            let expression = build_hit_test_js(local_x, local_y);
            let (tx, rx) = oneshot::channel::<Result<Value, String>>();
            cdp.send(
                "Runtime.evaluate",
                serde_json::json!({
                    "expression": expression,
                    "returnByValue": true,
                    "silent": true,
                }),
                Box::new(move |result| {
                    let _ = tx.send(result);
                }),
            );
            let reply = tokio::time::timeout(HIT_TEST_TIMEOUT, rx)
                .await
                .ok()?
                .ok()?
                .ok()?;
            if reply.get("exceptionDetails").is_some() {
                return None;
            }
            let value = reply.pointer("/result/value")?.clone();
            if value.is_null() {
                return None;
            }
            serde_json::from_value::<HitTestResult>(value)
                .ok()?
                .normalized()
        })
    }
}

/// Wraps a [`CdpHandle`] into a shared [`SurfaceHitTester`].
#[must_use]
pub(crate) fn cdp_hit_tester(cdp: CdpHandle) -> Arc<dyn SurfaceHitTester> {
    Arc::new(CdpHitTester { cdp })
}

/// Builds the concise in-page DOM hit-test script evaluated via `Runtime.evaluate`.
///
/// Pierces open shadow roots and same-origin iframes, computes a concise CSS selector and
/// `surface`-relative bounding box, and extracts React component + `_debugSource` metadata
/// from `__reactFiber$` when present.
#[must_use]
fn build_hit_test_js(local_x: f64, local_y: f64) -> String {
    format!(
        r##"(function(localX, localY) {{
  try {{
    let doc = document;
    let x = localX;
    let y = localY;
    let offsetX = 0;
    let offsetY = 0;
    let el = null;

    for (let depth = 0; depth < 16; depth++) {{
      if (!doc || typeof doc.elementFromPoint !== "function") break;
      let hit = doc.elementFromPoint(x, y);
      if (!hit) break;
      let shadowDepth = 0;
      while (hit && hit.shadowRoot && shadowDepth < 16) {{
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
        shadowDepth++;
      }}
      el = hit;
      const tagUpper = el.tagName ? el.tagName.toUpperCase() : "";
      if (tagUpper === "IFRAME" || tagUpper === "FRAME") {{
        try {{
          const childDoc = el.contentDocument;
          if (childDoc && childDoc !== doc) {{
            const r = el.getBoundingClientRect();
            const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
            const cs = view.getComputedStyle(el);
            const dx = r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
            const dy = r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
            offsetX += dx;
            offsetY += dy;
            x -= dx;
            y -= dy;
            doc = childDoc;
            continue;
          }}
        }} catch (_) {{}}
      }}
      break;
    }}

    if (!el || !el.tagName) return null;
    const rect = el.getBoundingClientRect();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return null;

    const esc = (s) => (typeof CSS !== "undefined" && typeof CSS.escape === "function")
      ? CSS.escape(s)
      : String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1");

    function buildSelector(node) {{
      const parts = [];
      let cur = node;
      while (cur && cur.nodeType === 1 && parts.length < 4) {{
        const t = cur.tagName.toLowerCase();
        if (typeof cur.id === "string" && cur.id.trim()) {{
          parts.unshift("#" + esc(cur.id.trim()));
          break;
        }}
        let seg = t;
        if (cur.classList && cur.classList.length) {{
          let added = 0;
          for (let i = 0; i < cur.classList.length && added < 2; i++) {{
            const c = cur.classList[i];
            if (c && c.length <= 40) {{
              seg += "." + esc(c);
              added++;
            }}
          }}
        }}
        const parent = cur.parentElement;
        if (parent) {{
          let sameTag = 0;
          let index = 0;
          const siblings = parent.children;
          for (let i = 0; i < siblings.length; i++) {{
            if (siblings[i].tagName === cur.tagName) {{
              sameTag++;
              if (siblings[i] === cur) index = sameTag;
            }}
          }}
          if (sameTag > 1 && index > 0) {{
            seg += ":nth-of-type(" + index + ")";
          }}
        }}
        parts.unshift(seg);
        if (t === "body" || t === "html") break;
        cur = parent;
      }}
      return parts.join(" > ");
    }}

    function findFiber(node) {{
      for (let cur = node, d = 0; cur && d < 6; cur = cur.parentElement, d++) {{
        const keys = Object.keys(cur);
        for (let i = 0; i < keys.length; i++) {{
          const k = keys[i];
          if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {{
            return cur[k];
          }}
        }}
      }}
      return null;
    }}

    function fiberName(f) {{
      const t = f && f.type;
      if (!t || typeof t === "string") return null;
      if (typeof t === "function") return t.displayName || t.name || null;
      if (typeof t === "object") {{
        return t.displayName
          || (t.render && (t.render.displayName || t.render.name))
          || (t.type && (t.type.displayName || t.type.name))
          || null;
      }}
      return null;
    }}

    let component = undefined;
    let file = undefined;
    let line = undefined;
    const startFiber = findFiber(el);
    if (startFiber) {{
      let cur = startFiber;
      for (let step = 0; cur && step < 40; step++) {{
        if (!file && cur._debugSource && typeof cur._debugSource.fileName === "string") {{
          file = cur._debugSource.fileName;
          if (typeof cur._debugSource.lineNumber === "number" && cur._debugSource.lineNumber > 0) {{
            line = Math.floor(cur._debugSource.lineNumber);
          }}
        }}
        if (!component) {{
          const name = fiberName(cur);
          if (name && name !== "Anonymous") {{
            component = name;
          }}
        }}
        if (component && file) break;
        cur = cur._debugOwner || cur.return;
      }}
      if (!component) {{
        let curRet = startFiber.return;
        for (let step = 0; curRet && step < 40; step++) {{
          const name = fiberName(curRet);
          if (name && name !== "Anonymous") {{
            component = name;
            break;
          }}
          curRet = curRet.return;
        }}
      }}
    }}

    const tag = el.tagName.toLowerCase();
    const id = (typeof el.id === "string" && el.id.trim()) ? el.id.trim() : undefined;
    const classList = el.classList ? Array.from(el.classList).filter(Boolean).slice(0, 12) : [];
    const classes = classList.length ? classList : undefined;
    const rawText = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    const text = rawText ? rawText.slice(0, 120) : undefined;
    const rawA11y = el.getAttribute("data-a11y-id") || el.getAttribute("aria-label") || "";
    const a11yId = rawA11y.trim() ? rawA11y.trim().slice(0, 120) : undefined;
    const pageUrl = (window.location && typeof window.location.href === "string" && window.location.href)
      ? window.location.href
      : undefined;

    return {{
      tag,
      selector: buildSelector(el) || undefined,
      id,
      classes,
      text,
      a11yId,
      component,
      file,
      line,
      url: pageUrl,
      frameCoordinateSpace: "surface",
      frame: {{
        x: rect.left + offsetX,
        y: rect.top + offsetY,
        width: rect.width,
        height: rect.height
      }}
    }};
  }} catch (_) {{
    return null;
  }}
}})({local_x}, {local_y})"##
    )
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SurfaceManifest {
    pid: u32,
    surfaces: Vec<ManifestSurface>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestSurface {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window_id: Option<u32>,
    frame: SurfaceFrame,
    hit_test_url: String,
    token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HitTestRequest {
    surface_id: String,
    local_x: f64,
    local_y: f64,
    #[serde(default)]
    #[expect(dead_code, reason = "part of Annotator surfaces.md request schema")]
    screen_x: Option<f64>,
    #[serde(default)]
    #[expect(dead_code, reason = "part of Annotator surfaces.md request schema")]
    screen_y: Option<f64>,
    #[serde(default)]
    #[expect(dead_code, reason = "part of Annotator surfaces.md request schema")]
    x: Option<f64>,
    #[serde(default)]
    #[expect(dead_code, reason = "part of Annotator surfaces.md request schema")]
    y: Option<f64>,
}

struct RegisteredSurface {
    id: String,
    label: Option<String>,
    window_id: Option<u32>,
    frame: SurfaceFrame,
    hit_tester: Arc<dyn SurfaceHitTester>,
}

struct HitTestServer {
    port: u16,
    token: String,
    shutdown: Option<watch::Sender<bool>>,
}

impl HitTestServer {
    fn start(registry: Arc<Mutex<SurfaceRegistryInner>>) -> io::Result<Self> {
        let token = random_token_hex()?;
        let std_listener = StdTcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = std_listener.local_addr()?.port();
        std_listener.set_nonblocking(true)?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let listener = {
            let _guard = crate::live::RT.enter();
            TcpListener::from_std(std_listener)?
        };
        let shared_token: Arc<str> = Arc::from(token.as_str());

        crate::live::RT.spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let expected = Arc::clone(&shared_token);
                                let registry = Arc::clone(&registry);
                                tokio::spawn(handle_connection(stream, expected, registry));
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(25)).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            port,
            token,
            shutdown: Some(shutdown_tx),
        })
    }

    fn hit_test_url(&self) -> String {
        format!("http://127.0.0.1:{}/hit-test", self.port)
    }
}

impl Drop for HitTestServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(true);
        }
    }
}

struct SurfaceRegistryInner {
    manifest_dir: PathBuf,
    pid: u32,
    surfaces: HashMap<String, RegisteredSurface>,
    server: Option<HitTestServer>,
    last_manifest: Option<SurfaceManifest>,
    tmp_seq: u64,
}

impl SurfaceRegistryInner {
    fn manifest_path(&self) -> PathBuf {
        manifest_path(&self.manifest_dir, self.pid)
    }

    fn build_manifest(&self) -> Option<SurfaceManifest> {
        let server = self.server.as_ref()?;
        if self.surfaces.is_empty() {
            return None;
        }
        let hit_test_url = server.hit_test_url();
        let token = server.token.clone();
        let mut surfaces: Vec<ManifestSurface> = self
            .surfaces
            .values()
            .map(|entry| ManifestSurface {
                id: entry.id.clone(),
                label: entry.label.clone(),
                window_id: entry.window_id,
                frame: entry.frame,
                hit_test_url: hit_test_url.clone(),
                token: token.clone(),
            })
            .collect();
        surfaces.sort_by(|a, b| a.id.cmp(&b.id));
        Some(SurfaceManifest {
            pid: self.pid,
            surfaces,
        })
    }

    fn sync_manifest_to_disk(&mut self) {
        let next = self.build_manifest();
        if self.last_manifest == next {
            return;
        }
        match next {
            Some(manifest) => {
                self.tmp_seq = self.tmp_seq.wrapping_add(1);
                match write_manifest_atomic(&self.manifest_dir, self.pid, self.tmp_seq, &manifest) {
                    Ok(()) => {
                        self.last_manifest = Some(manifest);
                    }
                    Err(err) => {
                        log::warn!("annotator surfaces: failed to write manifest: {err}");
                    }
                }
            }
            None => {
                remove_manifest_file(&self.manifest_path());
                self.last_manifest = None;
            }
        }
    }
}

/// Process-wide (or test-scoped) registry of active offscreen CEF surfaces advertised to Annotator.
pub(crate) struct SurfaceRegistry {
    inner: Arc<Mutex<SurfaceRegistryInner>>,
}

impl fmt::Debug for SurfaceRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.inner.lock().map_or(0, |guard| guard.surfaces.len());
        f.debug_struct("SurfaceRegistry")
            .field("surface_count", &count)
            .finish_non_exhaustive()
    }
}

impl SurfaceRegistry {
    /// Creates a registry storing its manifest at `<manifest_dir>/<pid>.json`.
    #[must_use]
    pub(crate) fn new(manifest_dir: PathBuf, pid: u32) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SurfaceRegistryInner {
                manifest_dir,
                pid,
                surfaces: HashMap::new(),
                server: None,
                last_manifest: None,
                tmp_seq: 0,
            })),
        }
    }

    /// Registers or updates an active offscreen CEF surface.
    ///
    /// Deduplicates identical rounded frames and metadata so 120 Hz paint callbacks with
    /// unchanged rects perform zero allocations and zero disk I/O.
    pub(crate) fn upsert(
        &self,
        id: &str,
        label: Option<&str>,
        window_id: Option<u32>,
        frame: SurfaceFrame,
        hit_tester: &Arc<dyn SurfaceHitTester>,
    ) {
        if id.is_empty() || !frame.is_finite_and_at_least(MIN_SURFACE_SIZE_PT) {
            self.remove(id);
            return;
        }
        let rounded = frame.rounded();
        if !rounded.is_finite_and_at_least(MIN_SURFACE_SIZE_PT) {
            self.remove(id);
            return;
        }

        let Ok(mut guard) = self.inner.lock() else {
            return;
        };

        // Fast path: unchanged surface on steady-state repaint -> zero allocations, zero disk I/O.
        if let Some(existing) = guard.surfaces.get(id)
            && existing.label.as_deref() == label
            && existing.window_id == window_id
            && existing.frame == rounded
            && Arc::ptr_eq(&existing.hit_tester, hit_tester)
        {
            return;
        }

        if guard.server.is_none() {
            match HitTestServer::start(Arc::clone(&self.inner)) {
                Ok(server) => guard.server = Some(server),
                Err(err) => {
                    log::warn!("annotator surfaces: could not start hit-test server: {err}");
                    return;
                }
            }
        }

        guard.surfaces.insert(
            id.to_owned(),
            RegisteredSurface {
                id: id.to_owned(),
                label: label.map(str::to_owned),
                window_id,
                frame: rounded,
                hit_tester: Arc::clone(hit_tester),
            },
        );
        guard.sync_manifest_to_disk();
    }

    /// Unregisters a surface by `id`, removing the manifest file when none remain.
    pub(crate) fn remove(&self, id: &str) {
        if id.is_empty() {
            return;
        }
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        if guard.surfaces.remove(id).is_none() {
            return;
        }
        guard.sync_manifest_to_disk();
    }

    /// Clears all surfaces, stops the loopback HTTP server, and deletes the manifest file.
    pub(crate) fn shutdown(&self) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        guard.surfaces.clear();
        guard.server = None;
        guard.last_manifest = None;
        remove_manifest_file(&guard.manifest_path());
    }

    #[cfg(test)]
    fn manifest_path(&self) -> PathBuf {
        self.inner
            .lock()
            .map_or_else(|_| PathBuf::new(), |g| g.manifest_path())
    }

    #[cfg(test)]
    fn server_endpoint(&self) -> Option<(String, String)> {
        let guard = self.inner.lock().ok()?;
        let server = guard.server.as_ref()?;
        Some((server.hit_test_url(), server.token.clone()))
    }
}

impl Drop for SurfaceRegistry {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn default_manifest_dir() -> PathBuf {
    let base = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join(".annotator").join("surfaces")
}

fn manifest_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("{pid}.json"))
}

fn remove_manifest_file(path: &Path) {
    if let Err(err) = std::fs::remove_file(path)
        && err.kind() != io::ErrorKind::NotFound
    {
        log::warn!(
            "annotator surfaces: failed to remove manifest {}: {err}",
            path.display()
        );
    }
}

fn global_registry() -> &'static SurfaceRegistry {
    static REGISTRY: OnceLock<SurfaceRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| SurfaceRegistry::new(default_manifest_dir(), std::process::id()))
}

/// Registers or updates an active offscreen CEF surface in the process-wide Annotator registry.
pub(crate) fn upsert(
    id: &str,
    label: Option<&str>,
    window_id: Option<u32>,
    frame: SurfaceFrame,
    hit_tester: &Arc<dyn SurfaceHitTester>,
) {
    global_registry().upsert(id, label, window_id, frame, hit_tester);
}

/// Unregisters a surface from the process-wide Annotator registry.
pub(crate) fn remove(id: &str) {
    global_registry().remove(id);
}

/// Removes the process manifest file and stops the loopback hit-test server on clean shutdown.
pub(crate) fn shutdown() {
    global_registry().shutdown();
}

fn write_manifest_atomic(
    dir: &Path,
    pid: u32,
    tmp_seq: u64,
    manifest: &SurfaceManifest,
) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let json = serde_json::to_vec_pretty(manifest)
        .map_err(|err| io::Error::other(format!("serialize surface manifest: {err}")))?;
    if json.len() > MAX_MANIFEST_BYTES {
        return Err(io::Error::other(
            "surface manifest exceeds 256 KiB Annotator limit",
        ));
    }
    let target = manifest_path(dir, pid);
    let tmp = dir.join(format!(".{pid}.json.tmp.{tmp_seq}"));
    let result = (|| -> io::Result<()> {
        let mut file = create_private_file(&tmp)?;
        file.write_all(&json)?;
        file.flush()?;
        set_private_permissions(&tmp)?;
        std::fs::rename(&tmp, &target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(unix)]
fn create_private_file(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn create_private_file(path: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
}

#[cfg(unix)]
fn set_private_permissions(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_private_permissions(_path: &Path) -> io::Result<()> {
    Ok(())
}

/// 32 random bytes from the OS CSPRNG (`/dev/urandom`), formatted as 64 lowercase hex chars.
fn random_token_hex() -> io::Result<String> {
    let mut bytes = [0_u8; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn build_http_response(
    status_code: u16,
    reason: &str,
    content_type: Option<&str>,
    body: &[u8],
) -> Vec<u8> {
    let ct_line = match content_type {
        Some(ct) => format!("Content-Type: {ct}\r\n"),
        None => String::new(),
    };
    let head = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
         {ct_line}\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

fn json_error_body(message: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({ "error": message }))
        .unwrap_or_else(|_| b"{\"error\":\"internal error\"}".to_vec())
}

struct ParsedHead {
    method: String,
    path: String,
    authorization: Option<String>,
    content_length: usize,
    body_prefix: Vec<u8>,
}

async fn read_request_head(stream: &mut TcpStream) -> Option<ParsedHead> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 1024];
    let split_pos = loop {
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..read]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return None;
        }
    };

    let head_str = std::str::from_utf8(&buf[..split_pos]).ok()?;
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?;
    let path = target.split('?').next().unwrap_or(target).to_owned();

    let mut authorization = None;
    let mut content_length = 0_usize;

    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let lower = name.trim().to_ascii_lowercase();
        let trimmed = value.trim();
        match lower.as_str() {
            "authorization" => authorization = Some(trimmed.to_owned()),
            "content-length" => {
                content_length = trimmed.parse::<usize>().ok()?;
            }
            _ => {}
        }
    }

    let body_prefix = buf[split_pos + 4..].to_vec();
    Some(ParsedHead {
        method,
        path,
        authorization,
        content_length,
        body_prefix,
    })
}

async fn read_exact_body(
    stream: &mut TcpStream,
    prefix: Vec<u8>,
    content_length: usize,
) -> Option<Vec<u8>> {
    if content_length > MAX_BODY_BYTES {
        return None;
    }
    let mut body = prefix;
    if body.len() >= content_length {
        body.truncate(content_length);
        return Some(body);
    }
    body.reserve(content_length - body.len());
    let mut chunk = [0_u8; 2048];
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk[..to_read]))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some(body)
}

async fn handle_connection(
    mut stream: TcpStream,
    expected_token: Arc<str>,
    registry: Arc<Mutex<SurfaceRegistryInner>>,
) {
    let Some(head) = read_request_head(&mut stream).await else {
        return;
    };

    let authorized = head
        .authorization
        .as_deref()
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|provided| constant_time_eq(provided.as_bytes(), expected_token.as_bytes()));

    if !authorized {
        let response = build_http_response(
            401,
            "Unauthorized",
            Some("application/json; charset=utf-8"),
            &json_error_body("Unauthorized"),
        );
        let _ = stream.write_all(&response).await;
        let _ = stream.shutdown().await;
        return;
    }

    let response = match (head.method.as_str(), head.path.as_str()) {
        ("POST", "/hit-test") => {
            if head.content_length > MAX_BODY_BYTES {
                build_http_response(
                    413,
                    "Payload Too Large",
                    Some("application/json; charset=utf-8"),
                    &json_error_body("Request payload too large"),
                )
            } else {
                match read_exact_body(&mut stream, head.body_prefix, head.content_length).await {
                    None => build_http_response(
                        400,
                        "Bad Request",
                        Some("application/json; charset=utf-8"),
                        &json_error_body("Incomplete request body"),
                    ),
                    Some(raw_body) => match serde_json::from_slice::<HitTestRequest>(&raw_body) {
                        Err(err) => build_http_response(
                            400,
                            "Bad Request",
                            Some("application/json; charset=utf-8"),
                            &json_error_body(&format!("Invalid hit-test payload: {err}")),
                        ),
                        Ok(req) if !req.local_x.is_finite() || !req.local_y.is_finite() => {
                            build_http_response(
                                400,
                                "Bad Request",
                                Some("application/json; charset=utf-8"),
                                &json_error_body("Non-finite coordinates"),
                            )
                        }
                        Ok(req) => {
                            let tester = {
                                let guard = registry.lock().ok();
                                guard.and_then(|g| {
                                    g.surfaces
                                        .get(&req.surface_id)
                                        .map(|entry| Arc::clone(&entry.hit_tester))
                                })
                            };
                            let hit = match tester {
                                Some(tester) => tokio::time::timeout(
                                    HIT_TEST_TIMEOUT,
                                    tester.hit_test(req.local_x, req.local_y),
                                )
                                .await
                                .ok()
                                .flatten()
                                .and_then(HitTestResult::normalized),
                                None => None,
                            };
                            match hit {
                                Some(result) => match serde_json::to_vec(&result) {
                                    Ok(body) if body.len() <= MAX_RESPONSE_BYTES => {
                                        build_http_response(
                                            200,
                                            "OK",
                                            Some("application/json; charset=utf-8"),
                                            &body,
                                        )
                                    }
                                    _ => build_http_response(204, "No Content", None, &[]),
                                },
                                None => build_http_response(204, "No Content", None, &[]),
                            }
                        }
                    },
                }
            }
        }
        _ => build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            &json_error_body("Not found"),
        ),
    };

    let _ = stream.write_all(&response).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct MockHitTester {
        reply: Option<HitTestResult>,
    }

    impl SurfaceHitTester for MockHitTester {
        fn hit_test(&self, _local_x: f64, _local_y: f64) -> HitTestFuture {
            let reply = self.reply.clone();
            Box::pin(async move { reply })
        }
    }

    #[test]
    fn manifest_atomic_write_mode_0600_dedup_and_cleanup() {
        let Ok(tmp) = tempfile::tempdir() else {
            panic!("tempdir should create");
        };
        let registry = SurfaceRegistry::new(tmp.path().to_path_buf(), 42424);
        let path = registry.manifest_path();

        assert!(
            !path.exists(),
            "manifest should not exist before any surface registers"
        );
        assert!(
            registry.server_endpoint().is_none(),
            "hit-test server should start lazily on first registration"
        );

        let tester: Arc<dyn SurfaceHitTester> = Arc::new(MockHitTester { reply: None });
        registry.upsert(
            "web-panel.api",
            Some("API Panel"),
            Some(4711),
            SurfaceFrame {
                x: 420.4,
                y: 109.6,
                width: 640.2,
                height: 519.8,
            },
            &tester,
        );

        assert!(path.is_file(), "manifest file should exist after upsert");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let Ok(meta) = std::fs::metadata(&path) else {
                panic!("manifest metadata should read");
            };
            assert_eq!(
                meta.permissions().mode() & 0o777,
                0o600,
                "manifest file must have mode 0600"
            );
        }

        let Ok(raw) = std::fs::read_to_string(&path) else {
            panic!("manifest should be readable UTF-8 JSON");
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            panic!("manifest should be valid JSON");
        };
        assert_eq!(
            parsed.get("pid").and_then(Value::as_u64),
            Some(42424),
            "manifest pid matches"
        );
        let Some(surfaces) = parsed.get("surfaces").and_then(Value::as_array) else {
            panic!("manifest surfaces array missing");
        };
        assert_eq!(surfaces.len(), 1, "one registered surface");
        let surface = &surfaces[0];
        assert_eq!(
            surface.get("id").and_then(Value::as_str),
            Some("web-panel.api"),
            "surface id matches"
        );
        assert_eq!(
            surface.get("label").and_then(Value::as_str),
            Some("API Panel"),
            "surface label matches"
        );
        assert_eq!(
            surface.get("windowId").and_then(Value::as_u64),
            Some(4711),
            "windowId matches"
        );
        assert_eq!(
            surface.get("frame"),
            Some(&serde_json::json!({
                "x": 420.0,
                "y": 110.0,
                "width": 640.0,
                "height": 520.0
            })),
            "frame is rounded to integer screen points"
        );
        let token = surface
            .get("token")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert_eq!(token.len(), 64, "token is 32 random bytes hex-encoded");
        let hit_url = surface
            .get("hitTestUrl")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            hit_url.starts_with("http://127.0.0.1:") && hit_url.ends_with("/hit-test"),
            "hitTestUrl must be loopback /hit-test endpoint: {hit_url}"
        );

        // Verify dedup: overwrite file with sentinel bytes, call upsert with a frame that rounds
        // to the exact same integer rect, and verify zero disk I/O occurred.
        let sentinel = b"{\"dedup\":\"untouched\"}";
        assert!(
            std::fs::write(&path, sentinel).is_ok(),
            "writing sentinel should succeed"
        );
        registry.upsert(
            "web-panel.api",
            Some("API Panel"),
            Some(4711),
            SurfaceFrame {
                x: 419.6,
                y: 110.4,
                width: 639.7,
                height: 520.3,
            },
            &tester,
        );
        let Ok(after_same) = std::fs::read(&path) else {
            panic!("sentinel file should still be readable");
        };
        assert_eq!(
            after_same.as_slice(),
            sentinel,
            "identical rounded frame update must not rewrite the manifest"
        );

        // Verify changed frame DOES rewrite atomically.
        registry.upsert(
            "web-panel.api",
            Some("API Panel"),
            Some(4711),
            SurfaceFrame {
                x: 450.0,
                y: 110.0,
                width: 640.0,
                height: 520.0,
            },
            &tester,
        );
        let Ok(after_move) = std::fs::read_to_string(&path) else {
            panic!("updated manifest should read");
        };
        assert!(
            after_move.contains("450"),
            "moved frame must rewrite manifest"
        );

        // Unregister removes the manifest file completely.
        registry.remove("web-panel.api");
        assert!(
            !path.exists(),
            "manifest must be deleted when all surfaces unregister"
        );
    }

    #[test]
    fn hit_test_endpoint_auth_unknown_surface_and_valid_response() {
        let Ok(tmp) = tempfile::tempdir() else {
            panic!("tempdir should create");
        };
        let registry = SurfaceRegistry::new(tmp.path().to_path_buf(), 51515);
        let expected_hit = HitTestResult {
            tag: "button".to_owned(),
            selector: Some("#toolbar > button.send".to_owned()),
            element_path: None,
            id: Some("send-btn".to_owned()),
            classes: Some(vec!["btn".to_owned(), "send".to_owned()]),
            text: Some("Send Request".to_owned()),
            a11y_id: Some("api-send".to_owned()),
            component: Some("SendButton".to_owned()),
            file: Some("src/panels/ApiPanel.tsx".to_owned()),
            line: Some(42),
            url: Some("http://127.0.0.1:5173/api".to_owned()),
            frame_coordinate_space: "surface".to_owned(),
            frame: SurfaceFrame {
                x: 120.0,
                y: 24.0,
                width: 84.0,
                height: 32.0,
            },
        };
        let tester: Arc<dyn SurfaceHitTester> = Arc::new(MockHitTester {
            reply: Some(expected_hit),
        });
        registry.upsert(
            "web-panel.api",
            Some("API Panel"),
            Some(99),
            SurfaceFrame {
                x: 400.0,
                y: 100.0,
                width: 600.0,
                height: 500.0,
            },
            &tester,
        );

        let Some((url, token)) = registry.server_endpoint() else {
            panic!("hit-test server should be running after upsert");
        };

        let test_result: Result<(), String> = crate::live::RT.block_on(async {
            let client = reqwest::Client::builder()
                .no_proxy()
                .build()
                .map_err(|e| format!("client build failed: {e}"))?;

            let payload = serde_json::json!({
                "surfaceId": "web-panel.api",
                "x": 520,
                "y": 130,
                "screenX": 520,
                "screenY": 130,
                "localX": 120,
                "localY": 30
            });

            // 1. Missing bearer token -> 401
            let missing = client
                .post(&url)
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("missing token request failed: {e}"))?;
            assert_eq!(
                missing.status().as_u16(),
                401,
                "missing bearer token must return 401"
            );

            // 2. Wrong bearer token -> 401
            let wrong = client
                .post(&url)
                .header("Authorization", "Bearer 0000deadbeef")
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("wrong token request failed: {e}"))?;
            assert_eq!(
                wrong.status().as_u16(),
                401,
                "wrong bearer token must return 401"
            );

            // 3. Unknown surfaceId -> 204
            let unknown = client
                .post(&url)
                .header("Authorization", format!("Bearer {token}"))
                .json(&serde_json::json!({
                    "surfaceId": "does-not-exist",
                    "localX": 10,
                    "localY": 10,
                    "screenX": 410,
                    "screenY": 110
                }))
                .send()
                .await
                .map_err(|e| format!("unknown surface request failed: {e}"))?;
            assert_eq!(
                unknown.status().as_u16(),
                204,
                "unknown surfaceId must return 204 No Content"
            );

            // 4. Valid surfaceId -> 200 with surfaces.md-compliant JSON
            let ok = client
                .post(&url)
                .header("Authorization", format!("Bearer {token}"))
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("valid hit-test request failed: {e}"))?;
            assert_eq!(
                ok.status().as_u16(),
                200,
                "valid hit-test must return 200 OK"
            );
            let body: Value = ok
                .json()
                .await
                .map_err(|e| format!("decode hit-test JSON failed: {e}"))?;

            assert_eq!(
                body.get("tag").and_then(Value::as_str),
                Some("button"),
                "tag field matches"
            );
            assert_eq!(
                body.get("selector").and_then(Value::as_str),
                Some("#toolbar > button.send"),
                "selector field matches"
            );
            assert_eq!(
                body.get("classes"),
                Some(&serde_json::json!(["btn", "send"])),
                "classes field matches"
            );
            assert_eq!(
                body.get("component").and_then(Value::as_str),
                Some("SendButton"),
                "component field matches"
            );
            assert_eq!(
                body.get("file").and_then(Value::as_str),
                Some("src/panels/ApiPanel.tsx"),
                "file field matches"
            );
            assert_eq!(
                body.get("line").and_then(Value::as_u64),
                Some(42),
                "line field matches"
            );
            assert_eq!(
                body.get("frameCoordinateSpace").and_then(Value::as_str),
                Some("surface"),
                "frameCoordinateSpace must be surface"
            );
            assert_eq!(
                body.get("frame"),
                Some(&serde_json::json!({
                    "x": 120.0,
                    "y": 24.0,
                    "width": 84.0,
                    "height": 32.0
                })),
                "frame matches"
            );
            Ok(())
        });

        assert!(
            test_result.is_ok(),
            "hit-test HTTP test failed: {test_result:?}"
        );
    }

    #[test]
    fn local_rect_converts_to_global_top_left_screen_coordinates() {
        // Primary display 1440x900; 1000x700 window at CG top-left (200, 100)
        // -> AppKit bottom-left y = 900 - (100 + 700) = 100.
        let primary_view = ScreenRect {
            x: 200.0,
            y: 100.0,
            width: 1000.0,
            height: 700.0,
        };
        let frame = local_rect_to_global_top_left(primary_view, 900.0, (400.0, 44.0, 600.0, 656.0));
        assert_eq!(
            frame,
            Some(SurfaceFrame {
                x: 600.0,
                y: 144.0,
                width: 600.0,
                height: 656.0,
            }),
            "primary display window-local rect converts to global top-left screen points"
        );

        // Secondary display (1920x1080) placed above primary (height 900):
        // window 1200x800 at CG (100, -1000) -> CG bottom = -200 -> AppKit y = 900 - (-200) = 1100.
        let upper_display_view = ScreenRect {
            x: 100.0,
            y: 1100.0,
            width: 1200.0,
            height: 800.0,
        };
        let upper_frame =
            local_rect_to_global_top_left(upper_display_view, 900.0, (500.0, 50.0, 700.0, 750.0));
        assert_eq!(
            upper_frame,
            Some(SurfaceFrame {
                x: 600.0,
                y: -950.0,
                width: 700.0,
                height: 750.0,
            }),
            "display above primary preserves negative CoreGraphics y coordinates"
        );

        // Secondary display to the left of primary with negative x.
        let left_display_view = ScreenRect {
            x: -1800.0,
            y: 50.0,
            width: 1200.0,
            height: 800.0,
        };
        let left_frame =
            local_rect_to_global_top_left(left_display_view, 900.0, (600.0, 44.0, 600.0, 756.0));
        assert_eq!(
            left_frame,
            Some(SurfaceFrame {
                x: -1200.0,
                y: 94.0,
                width: 600.0,
                height: 756.0,
            }),
            "display left of primary preserves negative x coordinates"
        );

        // Clipping to window content view and rejecting sub-2x2 rects.
        let clipped =
            local_rect_to_global_top_left(primary_view, 900.0, (-20.0, 600.0, 200.0, 200.0));
        assert_eq!(
            clipped,
            Some(SurfaceFrame {
                x: 200.0,
                y: 700.0,
                width: 180.0,
                height: 100.0,
            }),
            "surface rect is clipped to content view bounds"
        );
        assert_eq!(
            local_rect_to_global_top_left(primary_view, 900.0, (10.0, 10.0, 1.5, 100.0)),
            None,
            "surfaces narrower than 2pt are rejected"
        );
        assert_eq!(
            local_rect_to_global_top_left(primary_view, 900.0, (f32::NAN, 10.0, 100.0, 100.0)),
            None,
            "non-finite coordinates are rejected"
        );
    }
}
