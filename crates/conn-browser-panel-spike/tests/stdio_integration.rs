#![forbid(unsafe_code)]

use std::io::{BufRead as _, BufReader, Write as _};
use std::process::{Command, Stdio};

use conn_panel_proto::{
    BrowserCmd, ColorScheme, PanelInbound, PanelOutbound, UiEventKind, UiNode, decode_line,
    encode_line,
};

fn find_browser_slot(node: &UiNode) -> Option<&str> {
    match node {
        UiNode::BrowserSlot { surface_id } => Some(surface_id.as_str()),
        UiNode::Column { children, .. }
        | UiNode::Row { children, .. }
        | UiNode::PillGroup { children, .. } => children.iter().find_map(find_browser_slot),
        _ => None,
    }
}

fn find_text_input_value<'a>(node: &'a UiNode, target_id: &str) -> Option<&'a str> {
    match node {
        UiNode::TextInput { id, value, .. } if id == target_id => Some(value.as_str()),
        UiNode::Column { children, .. }
        | UiNode::Row { children, .. }
        | UiNode::PillGroup { children, .. } => children
            .iter()
            .find_map(|child| find_text_input_value(child, target_id)),
        _ => None,
    }
}

fn read_outbound(reader: &mut BufReader<std::process::ChildStdout>) -> PanelOutbound {
    let mut line = String::new();
    let bytes = reader
        .read_line(&mut line)
        .unwrap_or_else(|err| panic!("failed reading child stdout: {err}"));
    assert!(bytes > 0, "expected outbound JSON line before EOF");
    decode_line(&line).unwrap_or_else(|err| panic!("failed decoding outbound JSON `{line}`: {err}"))
}

fn send_inbound(stdin: &mut std::process::ChildStdin, msg: &PanelInbound) {
    let encoded = encode_line(msg).unwrap_or_else(|err| panic!("failed encoding inbound: {err}"));
    stdin
        .write_all(encoded.as_bytes())
        .unwrap_or_else(|err| panic!("failed writing child stdin: {err}"));
    stdin
        .flush()
        .unwrap_or_else(|err| panic!("failed flushing child stdin: {err}"));
}

#[test]
fn stdio_child_handles_init_url_submit_appearance_and_eof() {
    let bin = env!("CARGO_BIN_EXE_conn-browser-panel");
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap_or_else(|err| panic!("failed spawning {bin}: {err}"));

    let mut stdin = child
        .stdin
        .take()
        .unwrap_or_else(|| panic!("child stdin not piped"));
    let stdout = child
        .stdout
        .take()
        .unwrap_or_else(|| panic!("child stdout not piped"));
    let mut reader = BufReader::new(stdout);

    // 1. Send Init and expect an initial Render tree containing a BrowserSlot.
    send_inbound(
        &mut stdin,
        &PanelInbound::Init {
            owner_key: "thread-42".into(),
            thread_id: Some("thread-42".into()),
            project_id: Some("proj-1".into()),
            workspace_root: Some("/tmp/demo".into()),
        },
    );
    let initial = read_outbound(&mut reader);
    let surface_id = match initial {
        PanelOutbound::Render { tree } => find_browser_slot(&tree)
            .unwrap_or_else(|| panic!("initial Render tree missing BrowserSlot"))
            .to_owned(),
        other => panic!("expected initial Render, got {other:?}"),
    };
    assert_eq!(
        surface_id, "thread-42:tab-1",
        "initial surface_id should match owner's first tab"
    );

    // 2. Submit "example.com" -> expect Navigate("https://example.com") + updated Render tree.
    send_inbound(
        &mut stdin,
        &PanelInbound::UiEvent {
            id: "url.submit".into(),
            kind: UiEventKind::Submit {
                value: "example.com".into(),
            },
        },
    );
    let nav_cmd = read_outbound(&mut reader);
    assert_eq!(
        nav_cmd,
        PanelOutbound::BrowserCommand {
            surface_id: surface_id.clone(),
            command: BrowserCmd::Navigate {
                url: "https://example.com".into(),
            },
        },
        "submitting example.com must emit Navigate with normalized https URL"
    );
    let updated_render = read_outbound(&mut reader);
    match updated_render {
        PanelOutbound::Render { tree } => {
            assert_eq!(
                find_browser_slot(&tree),
                Some(surface_id.as_str()),
                "updated Render tree must keep BrowserSlot"
            );
            assert_eq!(
                find_text_input_value(&tree, "url.input"),
                Some("https://example.com"),
                "URL TextInput value must reflect normalized URL"
            );
        }
        other => panic!("expected Render after Navigate, got {other:?}"),
    }

    // 3. Toggle appearance -> expect SetAppearance(Dark) + Render.
    send_inbound(
        &mut stdin,
        &PanelInbound::UiEvent {
            id: "appearance.toggle".into(),
            kind: UiEventKind::Click,
        },
    );
    let appearance_cmd = read_outbound(&mut reader);
    assert_eq!(
        appearance_cmd,
        PanelOutbound::BrowserCommand {
            surface_id,
            command: BrowserCmd::SetAppearance {
                scheme: ColorScheme::Dark,
            },
        },
        "appearance toggle must emit SetAppearance(Dark)"
    );
    let appearance_render = read_outbound(&mut reader);
    assert!(
        matches!(appearance_render, PanelOutbound::Render { .. }),
        "appearance toggle must follow with updated Render"
    );

    // 4. Close stdin -> child exits cleanly with code 0.
    drop(stdin);
    let status = child
        .wait()
        .unwrap_or_else(|err| panic!("failed waiting on child exit: {err}"));
    assert!(
        status.success(),
        "conn-browser-panel must exit cleanly on stdin EOF, got {status:?}"
    );
}
