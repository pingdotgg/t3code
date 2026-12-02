//! Thread-scoped panel display on connected desktops; browser tab automation needs preview.

use super::{Args, Cx, ToolError, ToolResult, bool_arg, fail, str_arg};
use conn_contract::{AgentPanelKind, AgentPanelRequest, from_json};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) async fn open(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let mut decoded = args.clone();
    super::trim_non_blank(&mut decoded, &["url", "tabId", "profileId"])?;
    let args = &decoded;
    let caller = cx.require_thread("This tool")?;
    cx.writing_caller().await?;
    let broker = cx
        .config()
        .features
        .panels
        .as_deref()
        .ok_or_else(|| fail("capability_denied", "Panel requests are not supported."))?;
    let panel = str_arg(args, "panel").unwrap_or_default();
    let browser = panel == "browser";
    let invalid = |message: &str| ToolError::Message(message.to_owned());
    if !browser
        && ["url", "tabId", "profileId"]
            .iter()
            .any(|key| str_arg(args, key).is_some())
    {
        return Err(invalid(
            "url, tabId and profileId apply to the browser panel only.",
        ));
    }
    if panel != "database" && args.contains_key("sql") {
        return Err(invalid("sql applies to the database panel only."));
    }
    if str_arg(args, "url").is_some() && str_arg(args, "tabId").is_some() {
        return Err(invalid("Pass url or tabId, not both."));
    }
    if browser && !broker.has_desktop() {
        return Err(invalid(
            "No Conn desktop app is connected to this server, so nothing can show the browser. Ask the user to open Conn on their Mac.",
        ));
    }
    let panel_kind = match panel {
        "browser" => AgentPanelKind::Browser,
        "database" => AgentPanelKind::Database,
        "mcp" => AgentPanelKind::Mcp,
        "diff" => AgentPanelKind::Diff,
        "files" => AgentPanelKind::Files,
        "terminal" => AgentPanelKind::Terminal,
        _ => return Err(super::internal("Unknown panel kind")),
    };
    if browser && (args.contains_key("url") || args.contains_key("tabId")) {
        return browser_tab(cx, broker, caller, args).await;
    }
    let request = AgentPanelRequest {
        request_id: "pending".into(),
        thread_id: caller.thread_id.clone(),
        panel: panel_kind,
        tab_id: None,
        sql: str_arg(args, "sql").map(str::to_owned),
        connection: None,
        run: None,
        mcp_server: None,
        mcp_call: None,
        addon_id: None,
        addon_action: None,
        addon_tool: None,
        addon_args: None,
        focus_window: bool_arg(args, "focusWindow").unwrap_or(true),
    };
    let shown = broker
        .show(request, Duration::from_secs(15))
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    Ok(json!({"panel":panel,"shownOn":shown.device_name.unwrap_or_else(|| "Conn desktop".into())}))
}

/// Timeout for `panel_list_tools` desktop relay.
const ADDON_LIST_TOOLS_TIMEOUT: Duration = Duration::from_secs(15);
/// Timeout for `panel_call_tool` desktop relay (covers `WebPanelHost::invoke_tool`'s 30s timeout).
const ADDON_CALL_TOOL_TIMEOUT: Duration = Duration::from_secs(35);

pub(super) async fn list_tools(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let mut decoded = args.clone();
    super::trim_non_blank(&mut decoded, &["panelId"])?;
    let args = &decoded;
    let caller = cx.require_thread("panel_list_tools")?;
    cx.writing_caller().await?;
    let broker = cx
        .config()
        .features
        .panels
        .as_deref()
        .ok_or_else(|| fail("capability_denied", "Panel requests are not supported."))?;
    if !broker.has_desktop() {
        return Err(ToolError::Message(
            "No Conn desktop app is connected to this server, so Conn cannot list panel tools. Ask the user to open Conn on their Mac.".into(),
        ));
    }
    let panel_filter = str_arg(args, "panelId").map(str::to_owned);
    let request = AgentPanelRequest {
        request_id: "pending".into(),
        thread_id: caller.thread_id.clone(),
        panel: AgentPanelKind::Addon,
        tab_id: None,
        sql: None,
        connection: None,
        run: None,
        mcp_server: None,
        mcp_call: None,
        addon_id: panel_filter.clone(),
        addon_action: Some("list_tools".into()),
        addon_tool: None,
        addon_args: None,
        focus_window: false,
    };
    let shown = broker
        .show(request, ADDON_LIST_TOOLS_TIMEOUT)
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    let raw = shown.addon_result.ok_or_else(|| {
        ToolError::Message(
            "The Conn desktop answered panel_list_tools without a catalog. It may run an older Conn."
                .into(),
        )
    })?;
    let mut panels = match raw {
        Value::Array(items) => items,
        Value::Object(mut obj) => obj
            .remove("panels")
            .and_then(|v| v.as_array().cloned())
            .ok_or_else(|| {
                ToolError::Message(
                    "The Conn desktop returned an invalid panel_list_tools catalog.".into(),
                )
            })?,
        _ => {
            return Err(ToolError::Message(
                "The Conn desktop returned an invalid panel_list_tools catalog.".into(),
            ));
        }
    };
    if let Some(filter) = panel_filter.as_deref() {
        panels.retain(|entry| entry.get("id").and_then(Value::as_str) == Some(filter));
    }
    Ok(json!({
        "panels": panels,
        "shownOn": shown.device_name.unwrap_or_else(|| "Conn desktop".into()),
    }))
}

pub(super) async fn call_tool(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let mut decoded = args.clone();
    super::trim_non_blank(&mut decoded, &["panelId", "tool"])?;
    let args = &decoded;
    let caller = cx.require_thread("panel_call_tool")?;
    cx.writing_caller().await?;
    let broker = cx
        .config()
        .features
        .panels
        .as_deref()
        .ok_or_else(|| fail("capability_denied", "Panel requests are not supported."))?;
    if !broker.has_desktop() {
        return Err(ToolError::Message(
            "No Conn desktop app is connected to this server, so nothing can run panel tools. Ask the user to open Conn on their Mac.".into(),
        ));
    }
    let panel_id = str_arg(args, "panelId")
        .ok_or_else(|| ToolError::Message("panelId is required.".into()))?;
    let tool_name =
        str_arg(args, "tool").ok_or_else(|| ToolError::Message("tool is required.".into()))?;
    let tool_args = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let request = AgentPanelRequest {
        request_id: "pending".into(),
        thread_id: caller.thread_id.clone(),
        panel: AgentPanelKind::Addon,
        tab_id: None,
        sql: None,
        connection: None,
        run: None,
        mcp_server: None,
        mcp_call: None,
        addon_id: Some(panel_id.to_owned()),
        addon_action: Some("call_tool".into()),
        addon_tool: Some(tool_name.to_owned()),
        addon_args: Some(tool_args),
        focus_window: bool_arg(args, "focusWindow").unwrap_or(true),
    };
    let shown = broker
        .show(request, ADDON_CALL_TOOL_TIMEOUT)
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    let result = shown.addon_result.ok_or_else(|| {
        ToolError::Message(
            "The Conn desktop ran the panel tool but sent no result. It may run an older Conn."
                .into(),
        )
    })?;
    Ok(json!({
        "panelId": panel_id,
        "tool": tool_name,
        "shownOn": shown.device_name.unwrap_or_else(|| "Conn desktop".into()),
        "result": result,
    }))
}

pub(super) async fn set_route(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let mut decoded = args.clone();
    super::trim_non_blank(&mut decoded, &["panelId"])?;
    let args = &decoded;
    let caller = cx.require_thread("panel_set_route")?;
    cx.writing_caller().await?;
    let broker = cx
        .config()
        .features
        .panels
        .as_deref()
        .ok_or_else(|| fail("capability_denied", "Panel requests are not supported."))?;
    if !broker.has_desktop() {
        return Err(ToolError::Message(
            "No Conn desktop app is connected to this server, so Conn cannot switch panel routes. Ask the user to open Conn on their Mac.".into(),
        ));
    }
    let panel_id = str_arg(args, "panelId")
        .ok_or_else(|| ToolError::Message("panelId is required.".into()))?;
    let next_url: Option<String> = match args.get("url") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(ToolError::InvalidParams(
                    "url must not be blank; pass null to reset to the default route.".into(),
                ));
            }
            Some(trimmed.to_owned())
        }
        Some(_) => {
            return Err(ToolError::InvalidParams(
                "url must be a string or null.".into(),
            ));
        }
    };
    let request = AgentPanelRequest {
        request_id: "pending".into(),
        thread_id: caller.thread_id.clone(),
        panel: AgentPanelKind::Addon,
        tab_id: None,
        sql: None,
        connection: None,
        run: None,
        mcp_server: None,
        mcp_call: None,
        addon_id: Some(panel_id.to_owned()),
        addon_action: Some("set_route".into()),
        addon_tool: None,
        addon_args: Some(json!({ "url": next_url })),
        focus_window: bool_arg(args, "focusWindow").unwrap_or(false),
    };
    let shown = broker
        .show(request, ADDON_LIST_TOOLS_TIMEOUT)
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    let raw = shown.addon_result.ok_or_else(|| {
        ToolError::Message(
            "The Conn desktop answered panel_set_route without route details. It may run an older Conn."
                .into(),
        )
    })?;
    let mut result = match raw {
        Value::Object(obj) => obj,
        _ => {
            return Err(ToolError::Message(
                "The Conn desktop returned an invalid panel_set_route result.".into(),
            ));
        }
    };
    result.insert("panelId".into(), json!(panel_id));
    result.insert(
        "shownOn".into(),
        json!(shown.device_name.unwrap_or_else(|| "Conn desktop".into())),
    );
    Ok(Value::Object(result))
}

/// How long `panel_open` waits for the desktop tab the Browser panel makes to register.
const DESKTOP_TAB_WAIT: Duration = Duration::from_secs(10);

/// `panel_open` for the browser with a `url` or a `tabId`: the thread's desktop tab, through the
/// desktop relay (`conn_preview::relay`). `tabId` shows that desktop tab; `url` shows the Browser
/// panel (which makes the thread's tab if it has none) and loads the page in the thread's desktop
/// tab. Either way the tab becomes the agent's current one, so `preview_*` calls without a
/// `tabId` drive it. Never falls back to the server's own browser.
async fn browser_tab(
    cx: &Cx<'_>,
    broker: &dyn crate::ports::PanelsPort,
    caller: &crate::ThreadCaller,
    args: &Args,
) -> ToolResult {
    use conn_preview::relay::{RelayCall, RelayFailure};
    let preview = cx.config().features.preview.as_ref().ok_or_else(|| {
        fail(
            "capability_denied",
            "This server has no browser relay, so it cannot reach desktop browser tabs. Open the browser panel without url or tabId.",
        )
    })?;
    let environment = cx.config().environment_id.as_str();
    let thread = caller.thread_id.as_str();
    let hosted = || preview.desktop_tabs(environment, thread);
    let tab = str_arg(args, "tabId");
    if let Some(tab) = tab
        && !hosted().iter().any(|h| h.tab == tab)
    {
        return Err(ToolError::Message(format!(
            "Tab {tab} is not a desktop browser tab of this thread. Use a desktop tab from preview_status tabs, or pass url."
        )));
    }
    let request = AgentPanelRequest {
        request_id: "pending".into(),
        thread_id: thread.to_owned(),
        panel: AgentPanelKind::Browser,
        tab_id: tab.map(str::to_owned),
        sql: None,
        connection: None,
        run: None,
        mcp_server: None,
        mcp_call: None,
        addon_id: None,
        addon_action: None,
        addon_tool: None,
        addon_args: None,
        focus_window: bool_arg(args, "focusWindow").unwrap_or(true),
    };
    let shown = broker
        .show(request, Duration::from_secs(15))
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    let deadline = tokio::time::Instant::now() + DESKTOP_TAB_WAIT;
    while hosted().is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if hosted().is_empty() {
        return Err(ToolError::Message(
            "The Conn desktop showed the browser panel, but no desktop tab registered for this thread. It may run an older Conn.".into(),
        ));
    }
    let (operation, input) = match str_arg(args, "url") {
        Some(url) => ("navigate", json!({ "url": url })),
        None => ("status", json!({})),
    };
    let relayed = preview
        .relay(RelayCall {
            environment_id: environment,
            thread,
            agent: &caller.provider_session_id,
            operation,
            input,
            tab,
            timeout_ms: None,
            update_current_tab: true,
            desktop_default: true,
        })
        .await
        .ok_or_else(|| ToolError::Message("No desktop browser tab serves this thread.".into()))?
        .map_err(|RelayFailure { tag, message }| ToolError::Preview { tag, message })?;
    let tab = relayed
        .value
        .get("tabId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or(relayed.tab);
    Ok(json!({
        "panel": "browser",
        "shownOn": shown.device_name.unwrap_or_else(|| "Conn desktop".into()),
        "tabId": tab,
    }))
}

pub(super) async fn database_query(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let caller = cx.require_thread("This tool")?;
    cx.writing_caller().await?;
    let broker = cx
        .config()
        .features
        .panels
        .as_deref()
        .ok_or_else(|| fail("capability_denied", "Panel requests are not supported."))?;
    let request = AgentPanelRequest {
        request_id: "pending".into(),
        thread_id: caller.thread_id.clone(),
        panel: AgentPanelKind::Database,
        tab_id: None,
        sql: str_arg(args, "sql").map(str::to_owned),
        connection: str_arg(args, "connection").map(str::to_owned),
        run: Some(true),
        mcp_server: None,
        mcp_call: None,
        addon_id: None,
        addon_action: None,
        addon_tool: None,
        addon_args: None,
        focus_window: bool_arg(args, "focusWindow").unwrap_or(true),
    };
    let shown = broker
        .show(request, PANEL_ACTION_TIMEOUT)
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    let database = shown.database.ok_or_else(||ToolError::Message("The Conn desktop showed the database panel but sent no result. It may run an older Conn.".into()))?;
    let mut result = conn_contract::to_json(&database);
    if let Some(fields) = result.as_object_mut() {
        fields.insert(
            "shownOn".into(),
            json!(shown.device_name.unwrap_or_else(|| "Conn desktop".into())),
        );
    }
    Ok(result)
}

const PANEL_ACTION_TIMEOUT: Duration = Duration::from_secs(90);

pub(super) async fn invoke(cx: &Cx<'_>, name: &str, args: &Args) -> ToolResult {
    let caller = cx.require_thread(name)?;
    cx.writing_caller().await?;
    let mut request = json!({"requestId":"pending","threadId":caller.thread_id,"panel":"mcp","focusWindow":args.get("focusWindow").cloned().unwrap_or(Value::Bool(true))});
    let result_key = if name == "mcp_connect" {
        if args.contains_key("url") == args.contains_key("command") {
            return Err(ToolError::Message("Pass url or command, not both.".into()));
        }
        if args.contains_key("command")
            && (args.contains_key("headers") || args.contains_key("transport"))
        {
            return Err(ToolError::Message(
                "headers and transport apply to url servers only.".into(),
            ));
        }
        if args.contains_key("url") && args.contains_key("env") {
            return Err(ToolError::Message(
                "env applies to command servers only.".into(),
            ));
        }
        let mut server = args.clone();
        server.remove("focusWindow");
        request["mcpServer"] = json!(server);
        "mcp"
    } else {
        let mut call = json!({"tool":args.get("tool"),"arguments":args.get("arguments").cloned().unwrap_or_else(||json!({}))});
        if let Some(server) = args.get("server") {
            call["server"] = server.clone();
        }
        request["mcpCall"] = call;
        "mcpCall"
    };
    let broker = cx
        .config()
        .features
        .panels
        .as_deref()
        .ok_or_else(|| fail("capability_denied", "Panel requests are not supported."))?;
    let response = broker
        .show(
            from_json(request).map_err(super::internal)?,
            PANEL_ACTION_TIMEOUT,
        )
        .await
        .map_err(|e| ToolError::Message(e.message))?;
    let response = conn_contract::to_json(&response);
    let mut result = response.get(result_key).filter(|v|v.is_object()).cloned().ok_or_else(|| ToolError::Message("The Conn desktop showed the MCP panel but sent no result. It may run an older Conn.".into()))?;
    result["shownOn"] = response
        .get("deviceName")
        .cloned()
        .unwrap_or_else(|| json!("Conn desktop"));
    Ok(result)
}

pub(super) async fn files(cx: &Cx<'_>, name: &str, args: &Args) -> ToolResult {
    use conn_contract::source::{FilesAction, SourceLines, workspace_relative};
    let caller = cx.require_thread(name)?;
    cx.writing_caller().await?;
    let broker = cx
        .config()
        .features
        .panels
        .as_ref()
        .ok_or_else(|| fail("capability_denied", "No desktop panel service."))?;
    let action = if name == "files_selection" {
        FilesAction::Selection
    } else {
        let path = str_arg(args, "path")
            .filter(|p| workspace_relative(p))
            .ok_or_else(|| fail("invalid_path", "Use a workspace-relative file path."))?;
        let number = |key: &str| {
            args.get(key)
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .filter(|&n| n > 0)
                .ok_or_else(|| fail("invalid_range", "Use positive, one-based line numbers."))
        };
        let lines = SourceLines {
            start_line: number("startLine")?,
            end_line: number("endLine")?,
        };
        if lines.end_line < lines.start_line {
            return Err(fail("invalid_range", "endLine precedes startLine."));
        }
        let excerpt = str_arg(args, "excerpt")
            .ok_or_else(|| fail("invalid_range", "Supply the exact lines to reveal."))?;
        FilesAction::Reveal {
            path: path.to_owned(),
            lines,
            excerpt: excerpt.to_owned(),
        }
    };
    let request = from_json(json!({"requestId":"pending","threadId":caller.thread_id,"panel":"files","focusWindow":false})).map_err(super::internal)?;
    let result = broker
        .show_action(request, Some(action), Duration::from_secs(15))
        .await
        .map_err(|e| fail(e.reason, e.message))?;
    if name == "files_selection" {
        Ok(json!({"selection":result.selection}))
    } else {
        Ok(json!({"shownOn":result.panel.device_name}))
    }
}

pub(super) async fn definition(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let caller = cx.require_thread("files_definition")?;
    let limits = cx.writing_caller().await?;
    if limits.runtime_mode != "full-access" || limits.interaction_mode != "default" {
        return Err(fail(
            "capability_denied",
            "Laravel runs the workspace's PHP and needs a full-access thread.",
        ));
    }
    let files = cx
        .config()
        .files
        .as_ref()
        .ok_or_else(|| fail("unavailable", "Workspace files are unavailable."))?;
    let projection = cx.projection(&caller.thread_id).await?;
    let thread = &projection["thread"];
    let project = super::worktree::project(cx, thread).await?;
    let root = thread["worktreePath"]
        .as_str()
        .or_else(|| project["workspaceRoot"].as_str())
        .ok_or_else(|| fail("unavailable", "Thread has no workspace."))?;
    let query = from_json(json!(args)).map_err(super::internal)?;
    let targets = files
        .navigation
        .definition(root, query, &files.internal)
        .await
        .map_err(|e| fail("definition_unavailable", e))?;
    Ok(json!({"targets":targets}))
}
