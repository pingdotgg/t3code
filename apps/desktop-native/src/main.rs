//! t3-desktop-native: an experimental native (no-webview) desktop GUI for T3 Code.
//!
//! Modes:
//!   t3-desktop-native                                  launch the iced GUI
//!   t3-desktop-native --headless --url URL --token T  run a protocol smoke test
//!       [--cwd DIR] [--prompt TEXT] [--seconds N]

mod api;
mod app;

use serde_json::Value;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let flag = |name: &str| -> Option<String> {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1).cloned())
    };

    if args.iter().any(|a| a == "--headless") {
        let url = flag("--url").unwrap_or_else(|| "http://127.0.0.1:8791".to_string());
        let token = flag("--token").expect("--token is required with --headless");
        let cwd = flag("--cwd").unwrap_or_else(|| ".".to_string());
        let prompt = flag("--prompt").unwrap_or_else(|| "Say hi in one sentence.".to_string());
        let seconds: u64 = flag("--seconds")
            .and_then(|s| s.parse().ok())
            .unwrap_or(20);
        return headless(&url, &token, &cwd, &prompt, seconds).await;
    }

    app::run().map_err(|e| anyhow::anyhow!("iced exited with error: {e}"))
}

async fn headless(url: &str, token: &str, cwd: &str, prompt: &str, seconds: u64) -> anyhow::Result<()> {
    eprintln!("[headless] connecting to {url} ...");
    let client = api::connect(url, token).await?;
    eprintln!("[headless] authenticated");

    let probe = client.probe().await?;
    eprintln!("[headless] server.probe -> {probe}");

    let _ = client.list_project_entries(cwd).await?;
    let projects = client.shell_projects().await?;
    eprintln!("[headless] shell projects -> {}", serde_json::to_string(&projects)?.chars().take(600).collect::<String>());
    let project_id = projects
        .first()
        .and_then(|e| e.get("id").or_else(|| e.get("projectId")).cloned())
        .and_then(|v| v.as_str().map(str::to_string));
    let Some(project_id) = project_id else {
        anyhow::bail!("no projects found for cwd {cwd}; pass --cwd of a known project");
    };
    eprintln!("[headless] using project {project_id}");

    let launched = client.launch_thread(&project_id, "native smoke test", prompt).await?;
    let thread_id = launched
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("launchThread returned no threadId: {launched}"))?
        .to_string();
    eprintln!("[headless] launched thread {thread_id}");

    let mut events = client.subscribe_thread(&thread_id).await?;
    eprintln!("[headless] subscribed; streaming events for {seconds}s ...");

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(seconds);
    let mut count = 0;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout_at(deadline, events.recv()).await {
            Ok(Some(item)) => {
                count += 1;
                let s = item.to_string();
                if s.contains("user_message") || s.contains("assistant_message") {
                    eprintln!("[event {count}] FULL: {s}");
                } else {
                    eprintln!("[event {count}] {}", &s[..s.len().min(200)]);
                }
            }
            Ok(None) => {
                eprintln!("[headless] stream ended after {count} items");
                break;
            }
            Err(_) => break,
        }
    }
    eprintln!("[headless] done, received {count} stream items");
    Ok(())
}
