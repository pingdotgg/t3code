//! Page operations over CDP: T3's `PageOperations` (`packages/shared/src/previewPage.ts`), as
//! `conn-preview/src/page.rs` ports them for the server's own browser. Browser-side work uses
//! Playwright's pinned injected DOM engine; Rust owns the transport.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use crate::PageError;
use crate::cdp::Cdp;
use crate::spec::{INJECTED_JS, spec};

fn err(error: impl ToString) -> PageError {
    PageError(error.to_string())
}

/// Runs `body` in the page's utility world, where Playwright's `injected` script lives.
pub(crate) async fn utility(cdp: &dyn Cdp, body: &str) -> Result<Value, PageError> {
    let tree = cdp
        .send("Page.getFrameTree", json!({}))
        .await
        .map_err(err)?;
    let frame = tree
        .pointer("/frameTree/frame/id")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PageError(
                "The page changed while capturing its snapshot. Take another snapshot.".into(),
            )
        })?;
    let world = cdp
        .send(
            "Page.createIsolatedWorld",
            json!({"frameId": frame, "worldName": "t3-preview"}),
        )
        .await
        .map_err(err)?;
    let context = world
        .get("executionContextId")
        .and_then(Value::as_u64)
        .ok_or_else(|| PageError("The preview page has no execution context.".into()))?;
    let present = cdp
        .send(
            "Runtime.evaluate",
            json!({"contextId": context, "expression": "!!globalThis.__connInjected", "returnByValue": true}),
        )
        .await
        .map_err(err)?;
    if present.pointer("/result/value").and_then(Value::as_bool) != Some(true) {
        let script = format!(
            "(()=>{{const module={{exports:{{}}}};{INJECTED_JS}\nglobalThis.__connInjected=new (module.exports.InjectedScript())(window,{{isUnderTest:false,sdkLanguage:'javascript',testIdAttributeName:'data-testid',stableRafCount:1,browserName:'chromium',customEngines:[],isUtilityWorld:true}});return true;}})()"
        );
        evaluate_world(cdp, context, &script).await?;
    }
    let script = format!("(async()=>{{const injected=globalThis.__connInjected;{body}}})()");
    evaluate_world(cdp, context, &script).await
}

async fn evaluate_world(cdp: &dyn Cdp, context: u64, script: &str) -> Result<Value, PageError> {
    let value = cdp
        .send(
            "Runtime.evaluate",
            json!({"contextId": context, "expression": script, "returnByValue": true, "awaitPromise": true}),
        )
        .await
        .map_err(err)?;
    if let Some(details) = value.get("exceptionDetails") {
        return Err(PageError(
            details
                .pointer("/exception/description")
                .or_else(|| details.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("The browser page operation failed.")
                .into(),
        ));
    }
    Ok(value
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null))
}

/// Values of masked inputs and inputs filled with a credential, to redact results against.
pub(crate) async fn secrets(cdp: &dyn Cdp) -> Result<Vec<String>, PageError> {
    let script = &spec()?.scripts.sensitive;
    let values = utility(cdp, &format!("return {script};")).await?;
    let values = values
        .as_array()
        .ok_or_else(|| PageError("The browser could not check hidden values.".into()))?;
    if values.len() > 64 {
        return Err(PageError(
            "The browser page holds too many hidden values to read safely.".into(),
        ));
    }
    let mut result = Vec::new();
    for value in values {
        if let Some(value) = value.as_str() {
            if value.len() > 4096 {
                return Err(PageError(
                    "A password field holds a value too long to hide, so no snapshot was taken."
                        .into(),
                ));
            }
            if !value.is_empty() {
                result.push(value.to_owned());
            }
        }
    }
    Ok(result)
}

/// Replaces every occurrence of a secret (raw, URI-encoded or JSON-escaped) in the strings and
/// keys of `value` (T3's `redactSensitiveValues`).
pub(crate) fn redact(value: &mut Value, secrets: &[String]) {
    let mut variants = Vec::new();
    for secret in secrets.iter().filter(|s| !s.is_empty()) {
        variants.push(secret.clone());
        variants.push(encode_component(secret));
        if let Ok(escaped) = serde_json::to_string(secret)
            && let Some(inner) = escaped.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
        {
            variants.push(inner.into());
        }
    }
    variants.sort_by_key(|s| std::cmp::Reverse(s.len()));
    variants.dedup();
    redact_in(value, &variants);
}

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn redact_in(value: &mut Value, variants: &[String]) {
    let redact_text = |text: &str| {
        if variants
            .iter()
            .any(|s| s.encode_utf16().count() < 4 && s == text)
        {
            return "[redacted]".into();
        }
        let mut text = text.to_owned();
        for secret in variants.iter().filter(|s| s.encode_utf16().count() >= 4) {
            text = text.replace(secret, "[redacted]");
        }
        text
    };
    match value {
        Value::String(text) => *text = redact_text(text),
        Value::Array(items) => {
            for item in items {
                redact_in(item, variants);
            }
        }
        Value::Object(fields) => {
            let original = std::mem::take(fields);
            for (key, mut value) in original {
                redact_in(&mut value, variants);
                fields.insert(redact_text(&key), value);
            }
        }
        _ => {}
    }
}

/// `PageOperations.snapshot`: the page's text, accessibility tree and a screenshot. The
/// screenshot is left out (empty data) when `include_image` is false. When `compact` is true,
/// `visibleText` is left empty and `accessibilityTree` keeps only headings, landmarks, and
/// interactive controls.
pub(crate) async fn snapshot(
    cdp: &dyn Cdp,
    include_image: bool,
    compact: bool,
    generation: &str,
) -> Result<Value, PageError> {
    let tree = cdp
        .send("Page.getFrameTree", json!({}))
        .await
        .map_err(err)?;
    let frames = child_frames(&tree);
    let scripts = &spec()?.scripts;
    let before = dotted_values(cdp, &tree, &scripts.dotted).await?;
    let mut page = utility(
        cdp,
        &format!(
            "globalThis.__connRefGeneration={};const result={};const tree=injected.ariaSnapshot(document.body,{{mode:'ai',boxes:true}});const MASKED_VALUE='••••••••';const ServerBrowserOperationError=Error;{}const dotted=dottedPattern({});result.url=withoutDataPayload(result.url);const safeTree=withoutTreeDataPayloads(tree);result.visibleText=dotted?result.visibleText.replace(dotted,MASKED_VALUE):result.visibleText;result.accessibilityTree=(dotted?maskTree(safeTree,dotted):safeTree).replace(/\\[ref=((?:f\\d+)?e\\d+)\\]/g,(_,ref)=>'[ref=t3-'+globalThis.__connRefGeneration+'-'+ref+']');{}return result;",
            json!(generation),
            scripts.snapshot,
            scripts.mask,
            before,
            SCROLL_REACH_JS
        ),
    )
    .await?;
    let metrics = cdp
        .send("Page.getLayoutMetrics", json!({}))
        .await
        .map_err(err)?;
    let width = metrics
        .pointer("/cssVisualViewport/clientWidth")
        .and_then(Value::as_f64)
        .unwrap_or(1280.);
    let height = metrics
        .pointer("/cssVisualViewport/clientHeight")
        .and_then(Value::as_f64)
        .unwrap_or(800.);
    let scale = (1280. / (width * 2.)).min(1.);
    let data = if include_image {
        let screenshot = cdp
            .send(
                "Page.captureScreenshot",
                json!({"format":"png","captureBeyondViewport":false,"clip":{"x":0,"y":0,"width":width,"height":height,"scale":scale}}),
            )
            .await
            .map_err(err)?;
        screenshot
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    } else {
        String::new()
    };
    let after = dotted_values(cdp, &tree, &scripts.dotted).await?;
    if before != after {
        return Err(PageError(
            "The page changed while capturing its snapshot. Take another snapshot.".into(),
        ));
    }
    let scroll_reach = take_scroll_reach(&mut page);
    if compact {
        page["visibleText"] = json!("");
        if let Some(tree) = page.get("accessibilityTree").and_then(Value::as_str) {
            let view = Viewport {
                width,
                scroll_reach: &scroll_reach,
            };
            page["accessibilityTree"] = json!(compact_accessibility_tree(tree, &view));
        }
    }
    if frames > 0
        && let Some(text) = page.get("accessibilityTree").and_then(Value::as_str)
    {
        page["accessibilityTree"] = json!(format!("{}\n{text}", frames_note(frames)));
    }
    for key in ["visibleText", "accessibilityTree"] {
        if let Some(text) = page.get(key).and_then(Value::as_str).map(str::to_owned) {
            page[key] = json!(text.chars().take(20_000).collect::<String>());
        }
    }
    page["consoleEntries"] = json!([]);
    page["networkEntries"] = json!([]);
    page["actionTimeline"] = json!([]);
    page["screenshot"] = json!({
        "mimeType": "image/png",
        "width": (width * 2. * scale).round() as u64,
        "height": (height * 2. * scale).round() as u64,
        "data": data,
    });
    Ok(page)
}

/// Masked field values in the top document and in every frame this session can read. A frame's
/// own content never reaches a snapshot, but the page around it may mirror a value (T3 reads
/// each frame's values too). A frame that cannot be read (another process) is skipped.
async fn dotted_values(cdp: &dyn Cdp, tree: &Value, script: &str) -> Result<Value, PageError> {
    let mut values = utility(cdp, &format!("return {script};")).await?;
    for frame in frame_ids(tree) {
        let Ok(world) = cdp
            .send(
                "Page.createIsolatedWorld",
                json!({"frameId": frame, "worldName": "t3-preview"}),
            )
            .await
        else {
            continue;
        };
        let Some(context) = world.get("executionContextId").and_then(Value::as_u64) else {
            continue;
        };
        if let (Ok(Value::Array(more)), Some(all)) = (
            evaluate_world(cdp, context, script).await,
            values.as_array_mut(),
        ) {
            all.extend(more);
        }
    }
    Ok(values)
}

/// The ids of every frame below the top document, nested ones included (at most 64).
fn frame_ids(tree: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let mut pending: Vec<&Value> = tree
        .pointer("/frameTree/childFrames")
        .and_then(Value::as_array)
        .map(|frames| frames.iter().collect())
        .unwrap_or_default();
    while let Some(node) = pending.pop() {
        if ids.len() >= 64 {
            break;
        }
        if let Some(id) = node.pointer("/frame/id").and_then(Value::as_str) {
            ids.push(id.to_owned());
        }
        if let Some(children) = node.get("childFrames").and_then(Value::as_array) {
            pending.extend(children);
        }
    }
    ids
}

/// How many frames the page embeds. A snapshot reads only the top document (its text and tree
/// scripts never enter a frame), so a frame's content cannot reach it.
fn child_frames(tree: &Value) -> usize {
    frame_ids(tree).len()
}

fn frames_note(frames: usize) -> String {
    let noun = if frames == 1 { "frame" } else { "frames" };
    format!(
        "# The page embeds {frames} {noun} (iframe); a frame's content is not in this snapshot."
    )
}

/// Lists, as `result.scrollReach`, the refs of nodes wholly left or right of the viewport that a
/// sideways scroll brings into view: an `overflow-x` scroll container (or the page) around them
/// has room to scroll that way. A compact tree keeps those nodes (a wide table's Edit column, a
/// kanban board's further columns). Nodes in a fixed layer, such as a closed drawer, are not
/// listed. Runs right after `ariaSnapshot`, whose ref map it reads.
const SCROLL_REACH_JS: &str = r#"const scrollReach=(()=>{const out=[];const map=injected._lastAriaSnapshotForQuery?.elements;if(!map)return out;const html=document.documentElement;const body=document.body;const W=visualViewport?.width??html.clientWidth;const style=e=>getComputedStyle(e);const up=e=>e.parentElement??(e.parentNode instanceof ShadowRoot?e.parentNode.host:null);const side=e=>{const r=e.getBoundingClientRect();const x=Math.round(r.x);return x+Math.round(r.width)<1?1:x>=W-1?2:0;};const room=(e,left)=>{const max=e.scrollWidth-e.clientWidth;if(max<1)return false;const at=Math.abs(e.scrollLeft);return left!==(style(e).direction==='rtl')?at>=1:at<=max-1;};const pageRoom=left=>{const o=style(html).overflowX!=='visible'?style(html).overflowX:body?style(body).overflowX:'visible';return !/hidden|clip/.test(o)&&room(document.scrollingElement??html,left);};const memo=new Map();const reach=el=>{const d=side(el);if(!d)return true;if(memo.has(el))return memo.get(el);memo.set(el,false);const r=el.getBoundingClientRect();let v=false;for(let e=el;;){if(style(e).position==='fixed')break;const a=up(e);if(!a||a===body||a===html){v=pageRoom(d===1);break;}const s=style(a);if(s.overflowX!=='visible'){const b=a.getBoundingClientRect();const dir=r.right<=b.left+0.5?1:r.left>=b.right-0.5?2:0;if(dir){v=/^(auto|scroll|overlay)$/.test(s.overflowX)&&room(a,dir===1)&&reach(a);break;}}e=a;}memo.set(el,v);return v;};for(const [ref,el] of map){if(el.isConnected&&side(el)&&reach(el))out.push('t3-'+globalThis.__connRefGeneration+'-'+ref);}return out;})();result.scrollReach=scrollReach;"#;

#[derive(Debug)]
struct AriaNode<'a> {
    body: &'a str,
    had_children: bool,
    children: Vec<AriaNode<'a>>,
}

fn aria_role(body: &str) -> &str {
    let rest = body.strip_prefix('\'').unwrap_or(body);
    let end = rest.find([' ', ':', '\'', '"']).unwrap_or(rest.len());
    &rest[..end]
}

fn is_interactive_role(role: &str) -> bool {
    matches!(
        role,
        "link"
            | "button"
            | "textbox"
            | "searchbox"
            | "combobox"
            | "listbox"
            | "option"
            | "checkbox"
            | "radio"
            | "switch"
            | "tab"
            | "menuitem"
            | "menuitemcheckbox"
            | "menuitemradio"
            | "slider"
            | "spinbutton"
            | "treeitem"
    )
}

fn is_kept_leaf_role(role: &str) -> bool {
    matches!(role, "heading" | "dialog" | "alertdialog" | "alert")
}

fn is_landmark_container_role(role: &str) -> bool {
    matches!(
        role,
        "navigation"
            | "main"
            | "search"
            | "banner"
            | "form"
            | "tablist"
            | "menu"
            | "menubar"
            | "toolbar"
    )
}

fn flush_aria_stack<'a>(
    stack: &mut Vec<(usize, AriaNode<'a>)>,
    roots: &mut Vec<AriaNode<'a>>,
    target_depth: usize,
) {
    while stack
        .last()
        .is_some_and(|(depth, _)| *depth >= target_depth)
    {
        let Some((_, mut node)) = stack.pop() else {
            break;
        };
        node.had_children = !node.children.is_empty();
        if let Some((_, parent)) = stack.last_mut() {
            parent.children.push(node);
        } else {
            roots.push(node);
        }
    }
}

fn parse_aria_tree(tree: &str) -> Vec<AriaNode<'_>> {
    let mut roots: Vec<AriaNode<'_>> = Vec::new();
    let mut stack: Vec<(usize, AriaNode<'_>)> = Vec::new();
    for line in tree.lines() {
        let spaces = line.bytes().take_while(|&b| b == b' ').count();
        let Some(body) = line[spaces..].strip_prefix("- ") else {
            continue;
        };
        let depth = spaces / 2;
        flush_aria_stack(&mut stack, &mut roots, depth);
        stack.push((
            depth,
            AriaNode {
                body,
                had_children: false,
                children: Vec::new(),
            },
        ));
    }
    flush_aria_stack(&mut stack, &mut roots, 0);
    roots
}

/// The viewport a compact tree is cut to: its width, and the refs of nodes beside it that a
/// sideways scroll reaches (see `SCROLL_REACH_JS`).
pub(crate) struct Viewport<'a> {
    pub(crate) width: f64,
    pub(crate) scroll_reach: &'a HashSet<String>,
}

impl Viewport<'_> {
    /// Whether the compact tree leaves this node out: it sits wholly beside the viewport and no
    /// sideways scroll brings it into view.
    fn leaves_out(&self, body: &str) -> bool {
        off_screen(body, self.width)
            && !node_ref(body).is_some_and(|reference| self.scroll_reach.contains(reference))
    }
}

fn node_ref(body: &str) -> Option<&str> {
    let (_, rest) = body.split_once("[ref=")?;
    rest.split_once(']').map(|(reference, _)| reference)
}

/// Takes the `scrollReach` list the snapshot script added out of `page`.
fn take_scroll_reach(page: &mut Value) -> HashSet<String> {
    page.as_object_mut()
        .and_then(|page| page.remove("scrollReach"))
        .and_then(|refs| serde_json::from_value(refs).ok())
        .unwrap_or_default()
}

fn left_out_note(controls: usize) -> String {
    let noun = if controls == 1 { "control" } else { "controls" };
    format!(
        "# Left out: {controls} {noun} beside the viewport that no scroll reaches (such as a closed drawer); snapshot with compact: false to list them."
    )
}

/// Whether a node's `[box=x,y,w,h]` puts it wholly left or right of a viewport `width` wide.
/// Content above or below the viewport counts as on the page.
fn off_screen(body: &str, width: f64) -> bool {
    let Some((_, rest)) = body.split_once("[box=") else {
        return false;
    };
    let Some((numbers, _)) = rest.split_once(']') else {
        return false;
    };
    let numbers: Vec<f64> = numbers
        .split(',')
        .filter_map(|n| n.trim().parse().ok())
        .collect();
    let [x, _, w, _] = numbers.as_slice() else {
        return false;
    };
    // A zero-sized box is no sign: a `display: contents` link has one and still shows.
    x + w < 0. || *x >= width
}

fn compact_nodes<'a>(
    nodes: Vec<AriaNode<'a>>,
    parent_role: Option<&str>,
    view: &Viewport<'_>,
    left_out: &mut usize,
) -> Vec<AriaNode<'a>> {
    let mut out = Vec::new();
    for node in nodes {
        if node.body.starts_with('/') {
            if matches!(parent_role, Some("textbox" | "searchbox"))
                && node.body.starts_with("/placeholder:")
            {
                out.push(AriaNode {
                    body: node.body,
                    had_children: false,
                    children: Vec::new(),
                });
            }
            continue;
        }
        if node.body.starts_with("text:") || node.body == "text" {
            if matches!(parent_role, Some("alert" | "alertdialog")) {
                out.push(AriaNode {
                    body: node.body,
                    had_children: false,
                    children: Vec::new(),
                });
            }
            continue;
        }
        let role = aria_role(node.body);
        // A node out of sight takes its own properties (placeholder, text) with it; only
        // descendants that stand on their own stay. A control left out is counted for the note.
        if view.leaves_out(node.body) {
            if is_interactive_role(role) {
                *left_out += 1;
            }
            out.extend(compact_nodes(node.children, None, view, left_out));
            continue;
        }
        let kept_children = compact_nodes(node.children, Some(role), view, left_out);
        if is_interactive_role(role)
            || is_kept_leaf_role(role)
            || (is_landmark_container_role(role) && !kept_children.is_empty())
        {
            out.push(AriaNode {
                body: node.body,
                had_children: node.had_children,
                children: kept_children,
            });
        } else {
            out.extend(kept_children);
        }
    }
    out
}

fn render_aria_nodes(nodes: &[AriaNode<'_>], depth: usize, out: &mut String) {
    for node in nodes {
        if !out.is_empty() {
            out.push('\n');
        }
        for _ in 0..depth {
            out.push_str("  ");
        }
        out.push_str("- ");
        let body = if node.had_children && node.children.is_empty() {
            node.body.strip_suffix(':').unwrap_or(node.body)
        } else {
            node.body
        };
        out.push_str(body);
        render_aria_nodes(&node.children, depth + 1, out);
    }
}

/// Takes dialogs out of `nodes`, wherever they sit, into `dialogs`.
fn hoist_dialogs<'a>(
    nodes: Vec<AriaNode<'a>>,
    dialogs: &mut Vec<AriaNode<'a>>,
) -> Vec<AriaNode<'a>> {
    let mut kept = Vec::with_capacity(nodes.len());
    for mut node in nodes {
        if matches!(aria_role(node.body), "dialog" | "alertdialog") {
            dialogs.push(node);
        } else {
            node.children = hoist_dialogs(node.children, dialogs);
            kept.push(node);
        }
    }
    kept
}

/// Filters Playwright's YAML accessibility tree down to headings, landmarks, and interactive
/// controls while keeping `[ref=...]` locators and useful structure intact. Nodes wholly beside
/// the viewport that no sideways scroll reaches are dropped, and a first line counts the controls
/// among them. Content above or below the viewport stays. Open dialogs come first, so a long page
/// does not push them past the length limit.
pub(crate) fn compact_accessibility_tree(tree: &str, view: &Viewport<'_>) -> String {
    let roots = parse_aria_tree(tree);
    let mut left_out = 0;
    let compacted = compact_nodes(roots, None, view, &mut left_out);
    let mut dialogs = Vec::new();
    let rest = hoist_dialogs(compacted, &mut dialogs);
    let mut out = String::with_capacity(tree.len() / 4);
    if left_out > 0 {
        out.push_str(&left_out_note(left_out));
    }
    render_aria_nodes(&dialogs, 0, &mut out);
    render_aria_nodes(&rest, 0, &mut out);
    out
}

/// Embeds agent `input` in page JavaScript as `JSON.parse("…")`. An object literal would let a
/// `__proto__` key set the prototype, so `input.urlIncludes` and the like could come from a key
/// the policy never saw; `JSON.parse` keeps `__proto__` an own, inert property.
pub(crate) fn js_input(input: &Value) -> String {
    // A JSON string is a valid JS string literal.
    let literal = Value::String(input.to_string()).to_string();
    format!("JSON.parse({literal})")
}

const LOCATOR_JS: &str = r#"const raw=input.locator??input.selector;let selector=raw;if(selector?.startsWith('aria-ref=')){const match=/^aria-ref=t3-(\S+?)-((?:f\d+)?e\d+)$/.exec(selector);if(!match||match[1]!==globalThis.__connRefGeneration)throw Error('__conn_stale_ref');selector='aria-ref='+match[2];}const parsed=selector===undefined?null:injected.parseSelector(selector);const element=parsed===null?document.activeElement:injected.querySelector(parsed,document,true);"#;

/// The absolute upload paths in `input`.
pub(crate) fn upload_paths(input: &Value) -> Result<&Vec<Value>, PageError> {
    let paths = input
        .get("paths")
        .and_then(Value::as_array)
        .ok_or_else(|| PageError("Upload paths are missing.".into()))?;
    for path in paths {
        let path = path
            .as_str()
            .ok_or_else(|| PageError("Upload paths are missing.".into()))?;
        if !std::path::Path::new(path).is_absolute() {
            return Err(PageError(format!("Upload paths must be absolute: {path}")));
        }
    }
    Ok(paths)
}

/// `click`, `hover`, `type`, `select`, `press`, `scroll`, `drag` and `upload` (into a located
/// file input).
/// `sent` turns true once a click's first mouse button event goes to the page.
pub(crate) async fn action(
    cdp: &dyn Cdp,
    action: &str,
    input: &Value,
    sent: &AtomicBool,
) -> Result<Value, PageError> {
    let input_json = js_input(input);
    if action == "press" {
        return press(cdp, input).await;
    }
    if action == "scroll" {
        utility(cdp, &format!("const input={input_json};{LOCATOR_JS}if(!element&&parsed)throw Error('The target element is not attached.');(parsed?element:window).scrollBy(input.deltaX??0,input.deltaY??0);return null;")).await?;
        return Ok(json!({}));
    }
    if action == "type" {
        let result = utility(cdp, &format!("const input={input_json};{LOCATOR_JS}if(!element)throw Error('__conn_not_editable');const state=await injected.checkElementStates(element,['visible','enabled','editable']);if(state&&state!=='done')throw Error('__conn_not_editable');if(input.clear)return injected.fill(element,input.text);injected.focusNode(element,false);return 'needsinput';")).await?;
        if result.as_str() == Some("needsinput") {
            cdp.send(
                "Input.insertText",
                json!({"text": input.get("text").and_then(Value::as_str).unwrap_or_default()}),
            )
            .await
            .map_err(err)?;
        }
        if input.get("submit").and_then(Value::as_bool) == Some(true) {
            press(cdp, &json!({"key": "Enter"})).await?;
        }
        return Ok(json!({}));
    }
    if action == "select" {
        return utility(cdp, &format!("const input={input_json};{LOCATOR_JS}if(!element||element.tagName!=='SELECT')throw Error('__conn_not_editable');const values=input.values.map(v=>{{const option=[...element.options].find(o=>o.value===v)??[...element.options].find(o=>o.label.trim()===v.trim());return {{value:option?.value??v}};}});const selected=injected.selectOptions(element,values);return {{selected}};")).await;
    }
    if action == "upload" {
        let paths = input.get("paths");
        let node = utility(cdp, &format!("const input={input_json};{LOCATOR_JS}if(!element||element.tagName!=='INPUT'||element.type!=='file')throw Error('__conn_not_editable');element.setAttribute('data-conn-upload', 'active');return true;")).await?;
        if node != true {
            return Err(PageError("The upload target is not available.".into()));
        }
        let result = async {
            let doc = cdp.send("DOM.getDocument", json!({})).await.map_err(err)?;
            let root = doc
                .pointer("/root/nodeId")
                .and_then(Value::as_u64)
                .ok_or_else(|| PageError("The upload document is not available.".into()))?;
            let node = cdp
                .send(
                    "DOM.querySelector",
                    json!({"nodeId": root, "selector": "[data-conn-upload=active]"}),
                )
                .await
                .map_err(err)?;
            cdp.send(
                "DOM.setFileInputFiles",
                json!({"nodeId": node.get("nodeId"), "files": paths}),
            )
            .await
            .map_err(err)?;
            Ok::<_, PageError>(())
        }
        .await;
        let cleared = utility(cdp, "for (const node of document.querySelectorAll('[data-conn-upload=active]')) node.removeAttribute('data-conn-upload');return null;").await;
        result?;
        cleared?;
        return Ok(json!({}));
    }
    if action == "drag" {
        let from = point(cdp, &json!({"locator": input.get("source")})).await?;
        let to = point(cdp, &json!({"locator": input.get("target")})).await?;
        mouse(cdp, "mouseMoved", &from, "none", 0).await?;
        mouse(cdp, "mousePressed", &from, "left", 1).await?;
        mouse(cdp, "mouseMoved", &to, "left", 1).await?;
        mouse(cdp, "mouseReleased", &to, "left", 1).await?;
        return Ok(json!({}));
    }
    let point = point(cdp, input).await?;
    mouse(cdp, "mouseMoved", &point, "none", 0).await?;
    if action == "click" {
        let button = input
            .get("button")
            .and_then(Value::as_str)
            .unwrap_or("left");
        let count = input.get("clickCount").and_then(Value::as_u64).unwrap_or(1);
        sent.store(true, Ordering::Release);
        for click in 1..=count {
            mouse(cdp, "mousePressed", &point, button, click).await?;
            mouse(cdp, "mouseReleased", &point, button, click).await?;
        }
    }
    Ok(json!({}))
}

async fn point(cdp: &dyn Cdp, input: &Value) -> Result<Value, PageError> {
    if input.get("x").is_some() && input.get("y").is_some() {
        return Ok(json!({"x": input.get("x"), "y": input.get("y")}));
    }
    let input = js_input(input);
    loop {
        let result = utility(cdp, &format!("const input={input};{LOCATOR_JS}if(!element)throw Error('The target element is not attached.');const state=await injected.checkElementStates(element,['visible','stable','enabled']);if(state)throw Error('The target element is not ready.');element.scrollIntoView({{block:'center',inline:'center'}});const rect=element.getBoundingClientRect();const point={{x:Math.max(0,rect.x)+Math.min(rect.width,innerWidth-Math.max(0,rect.x))/2,y:Math.max(0,rect.y)+Math.min(rect.height,innerHeight-Math.max(0,rect.y))/2}};const hit=injected.expectHitTarget(point,element);if(hit!=='done')throw Error('The target element is obscured.');return point;")).await;
        match result {
            Err(error) if error.0.contains("The target element is") => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            result => return result,
        }
    }
}

async fn mouse(
    cdp: &dyn Cdp,
    kind: &str,
    point: &Value,
    button: &str,
    count: u64,
) -> Result<(), PageError> {
    cdp.send(
        "Input.dispatchMouseEvent",
        json!({"type": kind, "x": point.get("x"), "y": point.get("y"), "button": button, "clickCount": count}),
    )
    .await
    .map_err(err)?;
    Ok(())
}

async fn press(cdp: &dyn Cdp, input: &Value) -> Result<Value, PageError> {
    let mut chord = input
        .get("modifiers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut building = String::new();
    for c in input
        .get("key")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .chars()
    {
        if c == '+' && !building.is_empty() {
            chord.push(std::mem::take(&mut building));
        } else {
            building.push(c);
        }
    }
    chord.push(building);
    let keys = &spec()?.keys;
    let descriptions = chord
        .iter()
        .map(|name| {
            keys.get(if name == "ControlOrMeta" {
                "Control"
            } else {
                name.as_str()
            })
            .cloned()
            .ok_or_else(|| PageError(format!("keyboard.press: Unknown key: \"{name}\"")))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut modifiers = 0u64;
    for description in &descriptions {
        modifiers |= modifier(description);
        dispatch_key(cdp, description, modifiers, true).await?;
    }
    for description in descriptions.iter().rev() {
        modifiers &= !modifier(description);
        dispatch_key(cdp, description, modifiers, false).await?;
    }
    Ok(json!({}))
}

fn modifier(description: &Value) -> u64 {
    match description.get("key").and_then(Value::as_str) {
        Some("Alt") => 1,
        Some("Control") => 2,
        Some("Meta") => 4,
        Some("Shift") => 8,
        _ => 0,
    }
}

async fn dispatch_key(
    cdp: &dyn Cdp,
    description: &Value,
    modifiers: u64,
    down: bool,
) -> Result<(), PageError> {
    let description = if modifiers & 8 != 0 {
        description.get("shifted").unwrap_or(description)
    } else {
        description
    };
    let text = if modifiers & 7 == 0 {
        description
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
    } else {
        ""
    };
    cdp.send(
        "Input.dispatchKeyEvent",
        json!({
            "type": if !down { "keyUp" } else if text.is_empty() { "rawKeyDown" } else { "keyDown" },
            "key": description.get("key"),
            "code": description.get("code"),
            "windowsVirtualKeyCode": description.get("keyCode"),
            "location": description.get("location"),
            "text": if down { text } else { "" },
            "modifiers": modifiers,
        }),
    )
    .await
    .map_err(err)?;
    Ok(())
}

/// `PageOperations.waitFor`.
pub(crate) async fn wait_for(cdp: &dyn Cdp, input: &Value) -> Result<Value, PageError> {
    let timeout = input
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .unwrap_or(15_000);
    let input = js_input(input);
    let script = format!(
        "const input={input};{LOCATOR_JS}return (parsed===null||injected.querySelectorAll(parsed,document).length>0)&&(input.text===undefined||(document.body?.innerText??'').includes(input.text))&&(input.urlIncludes===undefined||location.href.includes(input.urlIncludes));"
    );
    let result = tokio::time::timeout(Duration::from_millis(timeout), async {
        let mut interval = tokio::time::interval(Duration::from_millis(100));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            match utility(cdp, &script).await {
                Ok(value) if value == true => return Ok(json!({})),
                Err(error) if error.0.contains("__conn_stale_ref") => return Err(error),
                _ => {}
            }
        }
    })
    .await;
    result.unwrap_or_else(|_| {
        Err(PageError(format!(
            "Preview automation waitFor timed out after {timeout}ms."
        )))
    })
}

/// Why a click that never reached the page timed out (`namedTargetTimeout`).
pub(crate) async fn target_timeout(cdp: &dyn Cdp, input: &Value) -> String {
    let selector = input.get("locator").or_else(|| input.get("selector"));
    let Some(selector) = selector else {
        return String::new();
    };
    let target = serde_json::to_string(selector).unwrap_or_default();
    let target = if target.chars().count() > 200 {
        format!("{}...", target.chars().take(200).collect::<String>())
    } else {
        target
    };
    let input = js_input(input);
    let script = format!(
        "const input={input};{LOCATOR_JS}return injected.querySelectorAll(parsed,document).length;"
    );
    match tokio::time::timeout(Duration::from_millis(250), utility(cdp, &script)).await {
        Ok(Ok(value)) if value.as_u64() == Some(0) => format!(
            " The click was not sent: no element matches {target}. Take a fresh snapshot and use its locator."
        ),
        Ok(Ok(_)) => format!(
            " The click was not sent: {target} matches an element that never became visible, stable, enabled and uncovered."
        ),
        _ => format!(" The click was not sent: {target} never became clickable."),
    }
}

/// `PageOperations.evaluate`.
pub(crate) async fn evaluate(
    cdp: &dyn Cdp,
    input: &Value,
    timeout_ms: u64,
) -> Result<Value, PageError> {
    let expression = input.get("expression").cloned().unwrap_or(Value::Null);
    let params = json!({
        "expression": expression,
        "awaitPromise": input.get("awaitPromise").and_then(Value::as_bool).unwrap_or(true),
        "returnByValue": true,
    });
    let first = tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        cdp.send("Runtime.evaluate", params.clone()),
    )
    .await;
    let mut result = match first {
        Ok(result) => result.map_err(err)?,
        Err(_) => return Err(evaluation_timeout(cdp, timeout_ms).await),
    };
    // A parse error has a scriptId but no stack and ran nothing, so the REPL mode (top-level
    // await) can retry it.
    if result
        .pointer("/exceptionDetails/exception/className")
        .and_then(Value::as_str)
        == Some("SyntaxError")
        && result.pointer("/exceptionDetails/scriptId").is_some()
        && result.pointer("/exceptionDetails/stackTrace").is_none()
        && input
            .get("expression")
            .and_then(Value::as_str)
            .is_some_and(|s| s.contains("await"))
    {
        let mut params = params;
        params["replMode"] = json!(true);
        result = match tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            cdp.send("Runtime.evaluate", params),
        )
        .await
        {
            Ok(result) => result.map_err(err)?,
            Err(_) => return Err(evaluation_timeout(cdp, timeout_ms).await),
        };
    }
    if let Some(details) = result.get("exceptionDetails") {
        // Marked so the page's own error text (such as a JSON parse "Unexpected token") is never
        // read as a selector error.
        return Err(PageError(format!(
            "{PAGE_EXCEPTION} {}",
            details
                .pointer("/exception/description")
                .or_else(|| details.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("JavaScript failed.")
        )));
    }
    let value = result
        .pointer("/result/value")
        .cloned()
        .or_else(|| result.pointer("/result/description").cloned())
        .unwrap_or(Value::Null);
    let bytes = serde_json::to_vec(&value).map_err(err)?.len();
    if bytes > MAX_EVALUATION_BYTES {
        return Err(PageError(format!(
            "__conn_result_too_large Evaluation result is {bytes} bytes; the limit is {MAX_EVALUATION_BYTES}."
        )));
    }
    Ok(value)
}

/// Marks an exception the evaluated expression threw.
pub(crate) const PAGE_EXCEPTION: &str = "__conn_page_exception";

/// T3's `MAX_EVALUATION_BYTES`.
pub(crate) const MAX_EVALUATION_BYTES: usize = 64_000;

async fn evaluation_timeout(cdp: &dyn Cdp, timeout_ms: u64) -> PageError {
    // Stops a busy script; an awaited promise is abandoned and settles unread.
    let _ = cdp.send("Runtime.terminateExecution", json!({})).await;
    PageError(format!(
        "__conn_timeout Evaluation did not finish within {timeout_ms}ms and was stopped."
    ))
}

/// `PageOperations.credentialLocked`.
pub(crate) async fn credential_locked(cdp: &dyn Cdp) -> Result<bool, PageError> {
    let value = cdp
        .send(
            "Runtime.evaluate",
            json!({"expression": "window[\"__t3codeCredentialLocked\"] === true", "returnByValue": true}),
        )
        .await
        .map_err(err)?;
    value
        .pointer("/result/value")
        .and_then(Value::as_bool)
        .ok_or_else(|| PageError("Credential lock state could not be checked.".into()))
}

/// `PageOperations.fillCredential`: inserts a test-login value into the input the field
/// expression finds. The value goes only to CDP: never into an expression, a result, an error
/// or the action timeline.
pub(crate) async fn fill_credential(
    cdp: &dyn Cdp,
    page_origin: impl Fn() -> Option<String>,
    input: &Value,
    remember: impl Fn(&str),
) -> Result<Value, PageError> {
    const GROUP: &str = "t3code-credential-fill";
    let status = |status: &str| Ok(json!({ "status": status }));
    let expected = input
        .get("expectedOrigin")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let field = input.get("field").cloned().unwrap_or(Value::Null);
    if page_origin().as_deref() != Some(expected) {
        return status("origin_mismatch");
    }
    let scripts = &spec()?.scripts;
    let call = |object: String, declaration: String, arguments: Vec<Value>| async move {
        let response = cdp
            .send(
                "Runtime.callFunctionOn",
                json!({
                    "objectId": object, "functionDeclaration": declaration,
                    "arguments": arguments.into_iter().map(|value| json!({"value": value})).collect::<Vec<_>>(),
                    "returnByValue": true, "userGesture": true,
                }),
            )
            .await
            .ok()?;
        if response.get("exceptionDetails").is_some() {
            return None;
        }
        response
            .pointer("/result/value")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let outcome = async {
        let found = cdp
            .send(
                "Runtime.evaluate",
                json!({"expression": input.get("fieldExpression"), "returnByValue": false, "objectGroup": GROUP}),
            )
            .await
            .ok();
        let object = found
            .as_ref()
            .filter(|f| f.get("exceptionDetails").is_none())
            .filter(|f| f.pointer("/result/subtype").and_then(Value::as_str) == Some("node"))
            .and_then(|f| f.pointer("/result/objectId").and_then(Value::as_str))
            .map(str::to_owned);
        let Some(object) = object else {
            return "field_not_found";
        };
        match call(
            object.clone(),
            scripts.credential_prepare.clone(),
            vec![field.clone()],
        )
        .await
        .as_deref()
        {
            Some("ready") => {}
            Some("not_editable") => return "not_editable",
            _ => return "insert_failed",
        }
        // The page may have navigated while the field was found.
        if page_origin().as_deref() != Some(expected) {
            return "origin_mismatch";
        }
        let value = input.get("value").cloned().unwrap_or(Value::Null);
        // Remembered before it goes in, so redaction covers it from then on.
        if field != "username"
            && let Some(secret) = value.as_str()
        {
            remember(secret);
        }
        match call(
            object,
            scripts.credential_insert.clone(),
            vec![field.clone(), value, json!(expected), json!(false)],
        )
        .await
        .as_deref()
        {
            Some("filled") => "filled",
            Some("origin_mismatch") => "origin_mismatch",
            _ => "insert_failed",
        }
    }
    .await;
    let _ = cdp
        .send("Runtime.releaseObjectGroup", json!({"objectGroup": GROUP}))
        .await;
    status(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_keys_encoded_values_and_overlapping_secrets_but_keeps_short_substrings() {
        let mut value = json!({"pass word":"raw pass word and pass%20word", "short":"x is fine", "exact":"x", "json":"line\\nsecret"});
        redact(
            &mut value,
            &[
                "pass word".into(),
                "pass".into(),
                "x".into(),
                "line\nsecret".into(),
            ],
        );
        assert_eq!(
            value,
            json!({"[redacted]":"raw [redacted] and [redacted]","short":"x is fine","exact":"[redacted]","json":"[redacted]"})
        );
    }

    #[test]
    fn encodes_like_encode_uri_component() {
        assert_eq!(encode_component("a b&c/é"), "a%20b%26c%2F%C3%A9");
        assert_eq!(encode_component("-_.!~*'()"), "-_.!~*'()");
    }

    #[test]
    fn compacts_accessibility_tree_to_headings_landmarks_and_interactive_controls() {
        let tree = "\
- banner [ref=t3-g-e1]:
  - img \"Hero Banner\" [ref=t3-g-e2]
- navigation \"Top\" [ref=t3-g-e3]:
  - list [ref=t3-g-e4]:
    - listitem [ref=t3-g-e5]:
      - 'link \"Deals: 50% off\" [ref=t3-g-e6] [cursor=pointer]':
        - /url: /deals?utm_source=very-long-tracking-query
        - img \"Promo\" [ref=t3-g-e7]
- main [ref=t3-g-e8]:
  - heading \"Catalog\" [level=1] [ref=t3-g-e9]
  - search [ref=t3-g-e10]:
    - searchbox \"Find\" [ref=t3-g-e11]:
      - /placeholder: Search items...
    - button \"Search\" [ref=t3-g-e12]
  - generic [ref=t3-g-e13]:
    - paragraph [ref=t3-g-e14]: Long non-interactive marketing copy that should be pruned.
    - textbox \"Email\" [ref=t3-g-e15]: user@example.com
    - checkbox \"Subscribe\" [checked] [ref=t3-g-e16]
    - combobox \"Sort\" [ref=t3-g-e17]:
      - option \"Featured\" [selected] [ref=t3-g-e18]
    - alert [ref=t3-g-e19]:
      - text: Free shipping over $50";

        let compacted = compact_accessibility_tree(tree, &view(&[]));
        assert_eq!(
            compacted,
            "\
- navigation \"Top\" [ref=t3-g-e3]:
  - 'link \"Deals: 50% off\" [ref=t3-g-e6] [cursor=pointer]'
- main [ref=t3-g-e8]:
  - heading \"Catalog\" [level=1] [ref=t3-g-e9]
  - search [ref=t3-g-e10]:
    - searchbox \"Find\" [ref=t3-g-e11]:
      - /placeholder: Search items...
    - button \"Search\" [ref=t3-g-e12]
  - textbox \"Email\" [ref=t3-g-e15]: user@example.com
  - checkbox \"Subscribe\" [checked] [ref=t3-g-e16]
  - combobox \"Sort\" [ref=t3-g-e17]:
    - option \"Featured\" [selected] [ref=t3-g-e18]
  - alert [ref=t3-g-e19]:
    - text: Free shipping over $50"
        );
    }

    #[test]
    fn compact_tree_drops_nodes_beside_the_viewport_and_lists_dialogs_first() {
        let tree = "\
- navigation \"Drawer\" [ref=t3-g-e1] [box=-300,0,280,900]:
  - link \"Hidden\" [ref=t3-g-e2] [box=-290,10,200,20]
  - textbox \"Filter\" [ref=t3-g-e11] [box=-290,40,200,20]:
    - /placeholder: Filter by name
- main [ref=t3-g-e3] [box=0,0,1280,4000]:
  - button \"Collapsed\" [ref=t3-g-e4] [box=10,10,0,0]
  - link \"Below the fold\" [ref=t3-g-e5] [box=10,2400,100,20]
  - button \"Offstage\" [ref=t3-g-e6] [box=1400,10,100,20]
  - generic [ref=t3-g-e7] [box=200,100,800,600]:
    - dialog \"Edit DNS record\" [ref=t3-g-e8] [box=300,150,600,400]:
      - textbox \"Name\" [ref=t3-g-e9] [box=320,200,200,30]
      - button \"Save\" [ref=t3-g-e10] [box=320,500,80,30]";
        assert_eq!(
            compact_accessibility_tree(tree, &view(&[])),
            "\
# Left out: 3 controls beside the viewport that no scroll reaches (such as a closed drawer); snapshot with compact: false to list them.
- dialog \"Edit DNS record\" [ref=t3-g-e8] [box=300,150,600,400]:
  - textbox \"Name\" [ref=t3-g-e9] [box=320,200,200,30]
  - button \"Save\" [ref=t3-g-e10] [box=320,500,80,30]
- main [ref=t3-g-e3] [box=0,0,1280,4000]:
  - button \"Collapsed\" [ref=t3-g-e4] [box=10,10,0,0]
  - link \"Below the fold\" [ref=t3-g-e5] [box=10,2400,100,20]"
        );
    }

    /// A viewport 1280 wide; `refs` are the nodes beside it that a sideways scroll reaches.
    fn view(refs: &[&str]) -> Viewport<'static> {
        Viewport {
            width: 1280.,
            scroll_reach: Box::leak(Box::new(refs.iter().map(|r| (*r).to_owned()).collect())),
        }
    }

    #[test]
    fn compact_tree_keeps_a_wide_tables_edit_column_that_a_scroll_reaches() {
        let tree = "\
- main [ref=t3-g-e1] [box=0,0,1280,900]:
  - table \"Users\" [ref=t3-g-e2] [box=0,100,2000,300]:
    - row \"Ada\" [ref=t3-g-e3] [box=0,140,2000,40]:
      - cell \"Ada\" [ref=t3-g-e4] [box=0,140,300,40]
      - cell \"Edit Delete\" [ref=t3-g-e5] [box=1700,140,300,40]:
        - button \"Edit\" [ref=t3-g-e6] [box=1710,145,80,30]
        - button \"Delete\" [ref=t3-g-e7] [box=1800,145,80,30]";
        assert_eq!(
            compact_accessibility_tree(tree, &view(&["t3-g-e5", "t3-g-e6", "t3-g-e7"])),
            "\
- main [ref=t3-g-e1] [box=0,0,1280,900]:
  - button \"Edit\" [ref=t3-g-e6] [box=1710,145,80,30]
  - button \"Delete\" [ref=t3-g-e7] [box=1800,145,80,30]"
        );
        // Had no scroll reached them, the tree would say what it left out.
        assert_eq!(
            compact_accessibility_tree(tree, &view(&[])),
            "\
# Left out: 2 controls beside the viewport that no scroll reaches (such as a closed drawer); snapshot with compact: false to list them."
        );
    }

    #[test]
    fn compact_tree_keeps_kanban_columns_a_scroll_reaches_and_drops_a_closed_drawer() {
        let tree = "\
- navigation \"Menu\" [ref=t3-g-e1] [box=-320,0,300,900]:
  - link \"Settings\" [ref=t3-g-e2] [box=-310,10,200,20]
- main [ref=t3-g-e3] [box=0,0,1280,900]:
  - heading \"Board\" [level=1] [ref=t3-g-e4] [box=10,10,200,30]
  - generic [ref=t3-g-e5] [box=0,60,1280,800]:
    - region \"To do\" [ref=t3-g-e6] [box=10,60,300,800]:
      - button \"Add card\" [ref=t3-g-e7] [box=20,70,100,30]
    - region \"Done\" [ref=t3-g-e8] [box=1450,60,300,800]:
      - heading \"Done\" [level=2] [ref=t3-g-e9] [box=1460,70,100,30]
      - button \"Ship it\" [ref=t3-g-e10] [box=1460,110,100,30]
    - region \"Archive\" [ref=t3-g-e11] [box=1800,60,300,800]:
      - button \"Restore\" [ref=t3-g-e12] [box=1810,110,100,30]";
        assert_eq!(
            compact_accessibility_tree(
                tree,
                &view(&["t3-g-e8", "t3-g-e9", "t3-g-e10", "t3-g-e11", "t3-g-e12"])
            ),
            "\
# Left out: 1 control beside the viewport that no scroll reaches (such as a closed drawer); snapshot with compact: false to list them.
- main [ref=t3-g-e3] [box=0,0,1280,900]:
  - heading \"Board\" [level=1] [ref=t3-g-e4] [box=10,10,200,30]
  - button \"Add card\" [ref=t3-g-e7] [box=20,70,100,30]
  - heading \"Done\" [level=2] [ref=t3-g-e9] [box=1460,70,100,30]
  - button \"Ship it\" [ref=t3-g-e10] [box=1460,110,100,30]
  - button \"Restore\" [ref=t3-g-e12] [box=1810,110,100,30]"
        );
    }
}
