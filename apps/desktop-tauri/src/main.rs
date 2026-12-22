#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{self, BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::{webview::NewWindowResponse, Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

struct Backend(Child);

impl Drop for Backend {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Ok(None) = self.0.try_wait() {
            // An unreaped child retains its PID. Give the server time to close providers and SQLite.
            unsafe { libc::kill(self.0.id() as libc::pid_t, libc::SIGTERM) };
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                if let Ok(Some(_)) = self.0.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn pairing_url(line: &str) -> Option<Url> {
    let url = Url::parse(line.trim().strip_prefix("pairingUrl: ")?).ok()?;
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/pair"
        && url.query().is_none()
        && !url.fragment()?.strip_prefix("token=")?.is_empty())
    .then_some(url)
}

fn start_backend(mut command: Command, home: &Path) -> io::Result<(Backend, mpsc::Receiver<Url>)> {
    std::fs::create_dir_all(home)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    // WebKit keys preferences and the server keys session cookies by origin.
    let port_path = home.join("desktop-port");
    if let Some(port) = std::fs::read_to_string(&port_path)
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|port| {
            *port > 1024
                && std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, *port)).is_ok()
        })
    {
        command.arg("--port").arg(port.to_string());
    }
    let mut backend = Backend(
        command
            .args([
                "--mode",
                "web",
                "--no-browser",
                "--host",
                "127.0.0.1",
                "--base-dir",
            ])
            .arg(home)
            .env("T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD", "false")
            .env_remove("VITE_DEV_SERVER_URL")
            .env_remove("T3CODE_PORT")
            .env_remove("T3CODE_BOOTSTRAP_FD")
            .env_remove("T3CODE_LAN")
            .env_remove("T3CODE_DEV_AUTH_TOKEN")
            .env_remove("T3CODE_DEV_ALLOWED_ORIGINS")
            .env_remove("T3CODE_TAILSCALE_SERVE")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()?,
    );
    let stdout = backend.0.stdout.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    // The startup line carries an administrative credential. Never forward stdout to logs.
    std::thread::spawn(move || {
        let mut lines = BufReader::new(stdout).lines().map_while(Result::ok);
        if let Some(url) = lines.find_map(|line| pairing_url(&line)) {
            let _ = tx.send(url);
            lines.for_each(drop);
        }
    });
    Ok((backend, rx))
}

fn connect_window(
    window: &tauri::WebviewWindow,
    ready: mpsc::Receiver<Url>,
    home: &Path,
    server: &OnceLock<Url>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut url = ready
        .recv_timeout(Duration::from_secs(60))
        .map_err(|error| io::Error::other(format!("Local T3 server failed to start: {error}")))?;
    if let Some(port) = url.port() {
        std::fs::write(home.join("desktop-port"), port.to_string())?;
    }
    url.set_path("/");
    let origin = url.origin();
    let app = window.app_handle();
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new("local-desktop")
            .local(false)
            .window("main")
            .remote(format!("{}/*", origin.ascii_serialization()))
            .permission("dialog:allow-open")
            .permission("notification:allow-request-permission")
            .permission("notification:allow-is-permission-granted")
            .permission("notification:allow-notify"),
    )?;
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new("integrated-titlebar")
            .windows(["main", "popup-*"])
            .remote(format!("{}/*", origin.ascii_serialization()))
            .permission("core:window:allow-start-dragging")
            .permission("core:window:allow-toggle-maximize")
            .permission("core:window:allow-minimize")
            .permission("core:window:allow-close"),
    )?;
    let _ = server.set(url.join("/")?);
    window.navigate(url)?;
    Ok(())
}

fn open_external(app: &tauri::AppHandle, url: &Url) {
    if matches!(url.scheme(), "https" | "http" | "mailto") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

fn integrated_titlebar<M: Manager<tauri::Wry>>(
    builder: WebviewWindowBuilder<'_, tauri::Wry, M>,
) -> WebviewWindowBuilder<'_, tauri::Wry, M> {
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        // Align the macOS controls with the 52px workspace header.
        .traffic_light_position(tauri::LogicalPosition::new(16., 28.));
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false);
    builder.initialization_script(include_str!("titlebar.js"))
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filter(|label| label == "main")
                .build(),
        )
        .setup(|app| {
            #[cfg(debug_assertions)]
            let (command, home) = {
                let root = Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../..")
                    .canonicalize()?;
                let mut command = Command::new("node");
                command.arg(root.join("apps/server/dist/bin.mjs"));
                (command, root.join(".t3/tauri"))
            };
            #[cfg(not(debug_assertions))]
            let (command, home) = (
                Command::new(
                    app.path()
                        .resource_dir()?
                        .join("runtime")
                        .join(if cfg!(windows) { "t3.exe" } else { "t3" }),
                ),
                app.path().app_local_data_dir()?,
            );
            let (backend, ready) = start_backend(command, &home)?;
            let server = Arc::new(OnceLock::<Url>::new());
            let allowed = server.clone();
            let navigation = app.handle().clone();
            let popup = app.handle().clone();
            let next_popup = AtomicUsize::new(0);
            // Warm the WebView without granting a loopback origin until the child announces its port.
            let window = integrated_titlebar(WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(Url::parse("about:blank")?),
            ))
            .title("T3 Code")
            .initialization_script(include_str!("bridge.js"))
            .inner_size(1280., 820.)
            .min_inner_size(680., 480.)
            .on_navigation(move |url| {
                let Some(server) = allowed.get() else {
                    return url.as_str() == "about:blank";
                };
                if url.origin() == server.origin() {
                    return true;
                }
                open_external(&navigation, url);
                false
            })
            .on_new_window(move |url, features| {
                // Thread portals and external-link handoffs both start with an empty document.
                if url.as_str() != "about:blank" {
                    open_external(&popup, &url);
                    return NewWindowResponse::Deny;
                }
                let label = format!("popup-{}", next_popup.fetch_add(1, Ordering::Relaxed));
                let navigation = popup.clone();
                let child_label = label.clone();
                let child = integrated_titlebar(WebviewWindowBuilder::new(
                    &popup,
                    label,
                    WebviewUrl::External(url),
                ))
                .window_features(features)
                .title("T3 Code")
                .on_navigation(move |target| {
                    if target.as_str() == "about:blank" {
                        return true;
                    }
                    open_external(&navigation, target);
                    let app = navigation.clone();
                    let label = child_label.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(window) = app.get_webview_window(&label) {
                            let _ = window.close();
                        }
                    });
                    false
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build();
                match child {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(_) => NewWindowResponse::Deny,
                }
            })
            .build()?;
            let _ = window
                .eval("document.documentElement?.style.setProperty('color-scheme', 'light dark')");
            app.manage(Mutex::new(Some(backend)));
            tauri::async_runtime::spawn_blocking(move || {
                if connect_window(&window, ready, &home, &server).is_err() {
                    let app = window.app_handle().clone();
                    if app.get_webview_window("main").is_some() {
                        window
                            .dialog()
                            .message("Could not start the local T3 Code server.")
                            .show(move |_| app.exit(1));
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Could not start T3 Code");
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app.state::<Mutex<Option<Backend>>>().lock().unwrap().take();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_credential_is_only_accepted_on_the_local_pairing_route() {
        let valid = "  pairingUrl: http://127.0.0.1:42123/pair#token=test";
        assert!(pairing_url(valid).is_some());
        for invalid in [
            valid.replace("127.0.0.1", "127.0.0.1.example.org"),
            valid.replace("127.0.0.1", "127.0.0.1@example.org"),
            valid.replace("#token", "?token"),
            valid.replace("/pair", "/redirect"),
            valid.replace("token=test", "token="),
        ] {
            assert!(pairing_url(&invalid).is_none());
        }
    }
}
