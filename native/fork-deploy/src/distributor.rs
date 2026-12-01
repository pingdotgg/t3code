use crate::{
    Activation, DESKTOP_APP, Result, SSH_TRANSPORT, describe_runs, digest,
    drain::{self, DrainHost},
    home, installed_version, now_ms, output, parse_activation, quote, root, run, s, ssh, ssh_input,
    valid_version,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
};

const COORDINATOR: &str = "r";
const COORDINATOR_HOSTNAME: &str = "r.jlzov.com";
const CONTROL: &str = "./.local/bin/t3-fork-deploy";
const UNIT: &str = "t3-fork-rollout";
const FACTORY_LABELS: &str = "repos/flexi767/caria/issues/1/labels";
const MANIFEST: &str = "fleet-release.json";
const RUNNER: &str = "ssh-runner.sh";
const MAC_HELPER: &str = "helper-darwin-arm64";
const LINUX_HELPER: &str = "helper-linux-x64";
const MAC_RUNTIME: &str = "fleet-darwin-arm64.tar";
const LINUX_RUNTIME: &str = "fleet-linux-x64.tar";
const M3_ROUTE: &str = "T3CODE_FLEET_M3_SSH_HOST";
const HOSTS: [(&str, &str); 6] = [
    ("m3", "T3CODE_FLEET_SKIP_M3"),
    ("j", ""),
    ("k", "T3CODE_FLEET_SKIP_K"),
    ("s", ""),
    ("r", "T3CODE_FLEET_SKIP_R"),
    ("m5", ""),
];

fn archive_root() -> Result<PathBuf> {
    Ok(home()?.join(".t3/fleet-archive"))
}

fn release_path(ver: &str) -> Result<PathBuf> {
    if !valid_version(ver) {
        return Err("Use an exact preview or nightly version".into());
    }
    Ok(archive_root()?.join(ver))
}

fn staging_path(ver: &str) -> Result<PathBuf> {
    if !valid_version(ver) {
        return Err("Use an exact preview or nightly version".into());
    }
    Ok(PathBuf::from(".t3/fleet-staging").join(ver))
}

pub fn host_staging(ver: &str) -> Result<PathBuf> {
    Ok(home()?.join(staging_path(ver)?))
}

fn desktop_zip(ver: &str) -> String {
    format!("T3-Code-{ver}-arm64.zip")
}

fn file_names(desktop: &str) -> [&str; 6] {
    [
        MAC_RUNTIME,
        LINUX_RUNTIME,
        desktop,
        MAC_HELPER,
        LINUX_HELPER,
        RUNNER,
    ]
}

fn shell_command(args: &[&str]) -> String {
    args.iter()
        .map(|arg| quote(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

fn coordinator_transport() -> String {
    format!("{SSH_TRANSPORT} -o HostName={COORDINATOR_HOSTNAME}")
}

fn on_coordinator(command: &str) -> Result<String> {
    ssh_input(&coordinator_transport(), COORDINATOR, command, None)
}

fn control(args: &[&str]) -> Result<String> {
    on_coordinator(&format!("{CONTROL} {}", shell_command(args)))
}

fn routing_env() -> impl Iterator<Item = (&'static str, String)> {
    HOSTS
        .into_iter()
        .map(|(_, skip)| skip)
        .filter(|skip| !skip.is_empty())
        .chain([M3_ROUTE])
        .filter_map(|key| env::var(key).ok().map(|value| (key, value)))
}

fn transfer(paths: &[&Path], destination: &str, transport: &str) -> Result<()> {
    let mut args = vec!["-azc", "--whole-file", "--partial", "-e", transport, "--"];
    args.extend(paths.iter().map(|path| s(path)));
    args.push(destination);
    run("rsync", &args)
}

fn source_metadata(builds: &Path, ver: &str) -> Result<Value> {
    let read = |platform: &str| -> Result<Value> {
        Ok(serde_json::from_str(&output(
            "tar",
            &[
                "-xOf",
                s(&builds.join(format!("fleet-{platform}.tar"))),
                &format!("t3-{ver}-{platform}/.fleet-source.json"),
            ],
        )?)?)
    };
    let source = read("linux-x64")?;
    if source["version"] != ver || source != read("darwin-arm64")? {
        return Err("Fork runtime source metadata does not match".into());
    }
    Ok(source)
}

fn build_linux_helper(target: &Path) -> Result<()> {
    let directory = ssh("j", "mktemp -d /tmp/t3-fork-helper.XXXXXXXX")?;
    let result = (|| {
        run(
            "rsync",
            &[
                "-az",
                "-e",
                SSH_TRANSPORT,
                "--exclude",
                "target",
                &format!("{}/", s(&root().join("native/fork-deploy"))),
                &format!("j:{directory}/"),
            ],
        )?;
        println!("Compiling the Linux deployment helper on J");
        ssh(
            "j",
            &format!(
                "set -e; cd {}; for tc in \"$HOME\"/.rustup/toolchains/*; do if [ -x \"$tc/bin/cargo\" ]; then export PATH=\"$tc/bin:$PATH\"; break; fi; done; cargo build --locked --release",
                quote(&directory)
            ),
        )?;
        run(
            "rsync",
            &[
                "-a",
                "-e",
                SSH_TRANSPORT,
                &format!("j:{directory}/target/release/t3-fork-deploy"),
                s(target),
            ],
        )
    })();
    let _ = ssh("j", &format!("rm -rf -- {}", quote(&directory)));
    result
}

fn prepare_upload(ver: &str, builds: &Path, metadata: &Path) -> Result<()> {
    if !valid_version(ver) {
        return Err("Use an exact preview or nightly version".into());
    }
    let source = source_metadata(builds, ver)?;
    build_linux_helper(&metadata.join(LINUX_HELPER))?;
    fs::copy(env::current_exe()?, metadata.join(MAC_HELPER))?;
    let runner = output(
        "node",
        &[
            "--input-type=module",
            "-e",
            &format!(
                "import {{buildRemoteT3RunnerScript}} from './packages/ssh/src/tunnel.ts';process.stdout.write(buildRemoteT3RunnerScript({{archiveVersion:{}}}));",
                serde_json::to_string(ver)?
            ),
        ],
    )?;
    fs::write(metadata.join(RUNNER), format!("{runner}\n"))?;
    let mut files = BTreeMap::new();
    for (name, path) in upload_files(ver, builds, metadata) {
        files.insert(name, digest(&path)?);
    }
    fs::write(
        metadata.join(MANIFEST),
        serde_json::to_vec_pretty(&json!({
            "version": ver,
            "source": source["source"],
            "upstream": source["upstream"],
            "files": files,
        }))?,
    )?;
    Ok(())
}

fn upload_files(ver: &str, builds: &Path, metadata: &Path) -> Vec<(String, PathBuf)> {
    let desktop = desktop_zip(ver);
    file_names(&desktop)
        .into_iter()
        .enumerate()
        .map(|(index, name)| {
            let directory = if index < 3 { builds } else { metadata };
            (name.into(), directory.join(name))
        })
        .collect()
}

pub fn publish(ver: &str, builds: &Path) -> Result<()> {
    env::set_current_dir(root())?;
    let metadata = builds.join("fleet-upload");
    fs::create_dir_all(&metadata)?;
    prepare_upload(ver, builds, &metadata)?;
    let incoming = control(&["coordinator-upload"])?;
    let mut paths: Vec<_> = upload_files(ver, builds, &metadata)
        .into_iter()
        .map(|(_, path)| path)
        .collect();
    paths.push(metadata.join(MANIFEST));
    let remote = format!("{COORDINATOR}:{incoming}/");
    println!("Uploading fork release {ver} to R");
    transfer(
        &paths.iter().map(PathBuf::as_path).collect::<Vec<_>>(),
        &remote,
        &coordinator_transport(),
    )?;
    println!(
        "{}",
        control(&[
            "coordinator-publish",
            "--version",
            ver,
            "--archive",
            &incoming
        ])?
    );
    Ok(())
}

pub fn begin_upload() -> Result<()> {
    let root = archive_root()?;
    run("install", &["-d", "-m", "700", s(&root)])?;
    println!(
        "{}",
        output("mktemp", &["-d", s(&root.join(".upload-XXXXXXXX"))])?
    );
    Ok(())
}

struct Release {
    path: PathBuf,
    manifest: Value,
}

impl Release {
    fn new(path: PathBuf, ver: &str) -> Result<Self> {
        let manifest: Value = serde_json::from_slice(&fs::read(path.join(MANIFEST))?)?;
        let source = manifest["source"].as_str().unwrap_or_default();
        let upstream = manifest["upstream"].as_str().unwrap_or_default();
        if manifest["version"] != ver
            || source.len() != 40
            || !source.bytes().all(|c| c.is_ascii_hexdigit())
            || !valid_version(upstream.strip_prefix('v').unwrap_or(upstream))
        {
            return Err("Invalid fleet release metadata".into());
        }
        Ok(Self { path, manifest })
    }

    fn source(&self) -> &str {
        self.manifest["source"].as_str().expect("validated source")
    }

    fn verify_file(&self, name: &str) -> Result<PathBuf> {
        let path = self.path.join(name);
        let expected = self.manifest["files"][name]
            .as_str()
            .ok_or("Missing release checksum")?;
        check_hash(&path, expected)?;
        Ok(path)
    }
}

fn check_hash(path: &Path, expected: &str) -> Result<()> {
    if digest(path)? != expected {
        return Err(format!("Checksum mismatch: {}", path.display()).into());
    }
    Ok(())
}

fn publish_release(release: &Release, target: &Path, ver: &str) -> Result<()> {
    let desktop = desktop_zip(ver);
    let names = file_names(&desktop);
    for name in names {
        release.verify_file(name)?;
    }
    match fs::rename(&release.path, target) {
        Ok(()) => Ok(()),
        Err(error) if target.is_dir() => {
            let existing = Release::new(target.to_path_buf(), ver)?;
            if existing.manifest["source"] != release.manifest["source"]
                || existing.manifest["upstream"] != release.manifest["upstream"]
                || names[..3]
                    .iter()
                    .any(|name| existing.manifest["files"][name] != release.manifest["files"][name])
            {
                return Err(format!("R already has a different release for {ver}: {error}").into());
            }
            for name in names {
                existing.verify_file(name)?;
            }
            fs::remove_dir_all(&release.path)?;
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

pub fn finish_upload(ver: &str, incoming: &Path) -> Result<()> {
    let target = release_path(ver)?;
    // The archive is private to the deployment account. Only a separate upload directory can be published.
    if incoming.parent() != target.parent()
        || !incoming
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with(".upload-"))
        || !incoming.symlink_metadata()?.is_dir()
    {
        return Err("Invalid fleet upload directory".into());
    }
    let release = Release::new(incoming.to_path_buf(), ver)?;
    publish_release(&release, &target, ver)?;
    println!("R has verified and stored {ver} at {}", target.display());
    Ok(())
}

pub fn validate_submission(flags: &BTreeMap<String, String>) -> Result<()> {
    let activation = parse_activation(flags)?;
    if flags.contains_key("detach") && !activation.drains() {
        return Err("--detach needs --when-idle-timeout or --force".into());
    }
    if !flags.contains_key("detach") && env::var_os("T3CODE_THREAD_ID").is_some() {
        return Err(
            "Inside a T3 turn, use --detach and end the turn so R can activate when idle.".into(),
        );
    }
    Ok(())
}

fn is_activation(operation: &str) -> bool {
    matches!(operation, "fleet" | "fleet-activate")
}

fn activation_flags(flags: &BTreeMap<String, String>) -> Vec<&str> {
    let mut args = Vec::new();
    if flags.contains_key("force") {
        args.push("--force");
    }
    if let Some(timeout) = flags.get("when-idle-timeout") {
        args.extend(["--when-idle-timeout", timeout]);
    }
    args
}

pub fn submit(operation: &str, ver: &str, flags: &BTreeMap<String, String>) -> Result<()> {
    if is_activation(operation) {
        validate_submission(flags)?;
    }
    let mut args = vec![
        "coordinator-submit",
        "--operation",
        operation,
        "--version",
        ver,
    ];
    args.extend(activation_flags(flags));
    if flags.contains_key("detach") {
        args.push("--detach");
    }
    println!("Rollout log on R: journalctl --user -u {UNIT}.service");
    let environment = routing_env()
        .map(|(key, value)| format!("{key}={}", quote(&value)))
        .collect::<Vec<_>>()
        .join(" ");
    println!(
        "{}",
        on_coordinator(&format!("{environment} {CONTROL} {}", shell_command(&args)))?
    );
    Ok(())
}

pub fn launch(operation: &str, ver: &str, flags: &BTreeMap<String, String>) -> Result<()> {
    Release::new(release_path(ver)?, ver)?;
    let helper = env::current_exe()?;
    let mut command = vec![
        "--user".to_string(),
        "--collect".into(),
        format!("--unit={UNIT}"),
        "--property=Type=exec".into(),
    ];
    if !flags.contains_key("detach") {
        command.push("--wait".into());
    }
    for (key, value) in routing_env() {
        command.push(format!("--setenv={key}={value}"));
    }
    command.extend(
        [
            s(&helper),
            "coordinator-run",
            "--operation",
            operation,
            "--version",
            ver,
        ]
        .map(String::from),
    );
    command.extend(activation_flags(flags).into_iter().map(String::from));
    run(
        "systemd-run",
        &command.iter().map(String::as_str).collect::<Vec<_>>(),
    )?;
    if flags.contains_key("detach") {
        println!("R accepted the rollout for {ver}. End this turn so the fleet can go idle.");
    } else {
        println!("R finished {operation} for {ver}.");
    }
    Ok(())
}

pub fn cancel() -> Result<()> {
    let unit = format!("{UNIT}.service");
    let status = on_coordinator(&format!(
        "systemctl --user is-active {} || true",
        quote(&unit)
    ))?;
    if status != "active" {
        println!("No rollout is active on R.");
        return Ok(());
    }
    on_coordinator(&format!(
        "systemctl --user kill --kill-whom=main --signal=SIGINT {}",
        quote(&unit)
    ))?;
    println!(
        "Cancellation requested on R. If the fleet is already switching, the switch will finish."
    );
    Ok(())
}

struct Host {
    name: &'static str,
    target: String,
}

impl Host {
    fn inventory() -> Vec<Self> {
        HOSTS
            .into_iter()
            .filter(|(_, skip)| skip.is_empty() || env::var_os(skip).is_none())
            .map(|(name, _)| Self {
                name,
                target: if name == "m3" {
                    env::var(M3_ROUTE).unwrap_or_else(|_| name.into())
                } else {
                    name.into()
                },
            })
            .collect()
    }

    fn local(&self) -> bool {
        self.name == COORDINATOR
    }
    fn desktop(&self) -> bool {
        self.name == "m5"
    }
    fn mac(&self) -> bool {
        self.desktop() || self.name == "m3"
    }

    fn helper(&self, ver: &str) -> String {
        format!(
            "./{}/t3-fork-deploy",
            staging_path(ver).expect("validated version").display()
        )
    }

    fn request(&self, ver: &str, args: &[&str]) -> Result<String> {
        if self.local() {
            return output(s(&env::current_exe()?), args);
        }
        let helper = self.helper(ver);
        let command = format!("{} {}", quote(&helper), shell_command(args));
        ssh(&self.target, &command)
    }

    fn install_helper(&self, release: &Release, ver: &str) -> Result<()> {
        if self.local() {
            return Ok(());
        }
        let directory = staging_path(ver)?;
        let name = if self.mac() { MAC_HELPER } else { LINUX_HELPER };
        let helper = release.verify_file(name)?;
        ssh(
            &self.target,
            &format!("install -d -m 700 -- {}", quote(s(&directory))),
        )?;
        transfer(
            &[&helper],
            &format!("{}:{}", self.target, self.helper(ver)),
            SSH_TRANSPORT,
        )?;
        Ok(())
    }

    fn stage_file(&self, release: &Release, ver: &str, name: &str, action: &str) -> Result<()> {
        let path = release.verify_file(name)?;
        let destination = if self.local() {
            path
        } else {
            let cached = staging_path(ver)?.join(name);
            transfer(
                &[&path],
                &format!("{}:{}", self.target, cached.display()),
                SSH_TRANSPORT,
            )?;
            let hash = self.request(ver, &["hash", "--archive", s(&cached)])?;
            if release.manifest["files"][name] != hash {
                return Err(format!("{}: checksum mismatch for {name}", self.name).into());
            }
            cached
        };
        println!(
            "{}: {}",
            self.name,
            self.request(
                ver,
                &[action, "--version", ver, "--archive", s(&destination)]
            )?
        );
        if !self.local() {
            ssh(&self.target, &format!("rm -- {}", quote(s(&destination))))?;
        }
        Ok(())
    }

    fn stage(&self, release: &Release, ver: &str) -> Result<()> {
        let ready = ["host-ready", "--version", ver, "--source", release.source()];
        if self.request(ver, &ready).is_err() {
            let name = if self.mac() {
                MAC_RUNTIME
            } else {
                LINUX_RUNTIME
            };
            self.stage_file(release, ver, name, "host-stage")?;
            self.request(ver, &ready)?;
        }
        if self.desktop()
            && self
                .request(ver, &["host-desktop-ready", "--version", ver])
                .is_err()
        {
            self.stage_file(release, ver, &desktop_zip(ver), "host-stage-desktop")?;
        }
        Ok(())
    }

    fn current(&self, ver: &str, source: &str) -> Result<bool> {
        let mut args = vec!["host-current", "--version", ver, "--source", source];
        if self.desktop() {
            args.push("--desktop");
        }
        match self.request(ver, &args)?.as_str() {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err(format!("{}: invalid version response", self.name).into()),
        }
    }

    fn verify_runner(&self, runner: &[u8], ver: &str) -> Result<()> {
        let actual = if self.local() {
            let mut command = std::process::Command::new("sh")
                .args(["-s", "--", "--version"])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()?;
            use std::io::Write;
            command
                .stdin
                .take()
                .ok_or("Runner input")?
                .write_all(runner)?;
            let result = command.wait_with_output()?;
            if !result.status.success() {
                return Err("SSH runner failed on R".into());
            }
            String::from_utf8(result.stdout)?.trim().to_string()
        } else {
            ssh_input(
                SSH_TRANSPORT,
                &self.target,
                "sh -s -- --version",
                Some(runner),
            )?
        };
        if actual != format!("t3 v{ver}") {
            return Err(format!("{}: SSH runner did not report {ver}", self.name).into());
        }
        Ok(())
    }
}

pub fn desktop_ready(ver: &str) -> Result<()> {
    if crate::desktop_is_installed(ver) {
        return Ok(());
    }
    verify_desktop(ver, &host_staging(ver)?.join("desktop"))
}

fn verify_desktop(ver: &str, directory: &Path) -> Result<()> {
    let app = directory.join(format!("{DESKTOP_APP}.app"));
    if installed_version(&app).as_deref() != Some(ver) {
        return Err("Wrong version in staged desktop app".into());
    }
    run("codesign", &["--verify", "--deep", "--strict", s(&app)])
}

pub fn stage_desktop(ver: &str, archive: &Path) -> Result<()> {
    let directory = host_staging(ver)?;
    let desktop = directory.join("desktop");
    let staging = directory.join(format!(".desktop-{}", std::process::id()));
    fs::create_dir(&staging)?;
    let result = (|| {
        run("ditto", &["-x", "-k", s(archive), s(&staging)])?;
        verify_desktop(ver, &staging)?;
        if desktop.exists() {
            fs::remove_dir_all(&desktop)?;
        }
        fs::rename(&staging, &desktop)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

fn verify_fleet(hosts: &[Host], runner: &[u8], ver: &str, source: &str) -> Result<()> {
    for host in hosts {
        if !host.current(ver, source)? {
            return Err(format!("{} does not report {ver}", host.name).into());
        }
        if !host.desktop() {
            host.verify_runner(runner, ver)?;
        }
        println!("{}: verified {ver}", host.name);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum FactoryAction {
    Read,
    Pause,
    Resume,
}

fn with_factory_pause(
    state: &Path,
    control: impl Fn(FactoryAction) -> Result<bool>,
    activate: impl FnOnce(&dyn Fn() -> Result<()>) -> Result<()>,
) -> Result<()> {
    let paused = control(FactoryAction::Read)?;
    let owned = match fs::read_to_string(state) {
        Ok(record) if matches!(record.as_str(), "held" | "switching") => true,
        Ok(_) => return Err(format!("Invalid factory pause record: {}", state.display()).into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(error.into()),
    };
    if paused && !owned {
        println!("The factory is already paused. The rollout will preserve that pause.");
        return activate(&|| Ok(()));
    }

    fn record(path: &Path, phase: &str) -> Result<()> {
        let temporary = path.with_extension("tmp");
        fs::write(&temporary, phase)?;
        fs::rename(temporary, path)?;
        Ok(())
    }

    if !owned {
        // Record ownership before the API call so a lost response can be recovered.
        record(state, "held")?;
    }
    let result = (|| {
        if !paused && !control(FactoryAction::Pause)? {
            return Err("Could not verify the Software Factory pause".into());
        }
        println!("Software Factory dispatch paused for the rollout.");
        activate(&|| record(state, "switching"))
    })();

    if result.is_err() && fs::read_to_string(state)? == "switching" {
        eprintln!("Software Factory stays paused until a complete rollout is verified.");
        return result;
    }
    let resume = (|| -> Result<()> {
        if control(FactoryAction::Resume)? {
            return Err("The pause label is still present".into());
        }
        fs::remove_file(state)?;
        println!("Software Factory dispatch resumed.");
        Ok(())
    })();
    match (result, resume) {
        (result, Ok(())) => result,
        (Ok(()), Err(error)) => Err(format!("Could not resume the Software Factory: {error}. Retry the activation to clear the rollout pause.").into()),
        (Err(rollout), Err(error)) => Err(format!("{rollout}\nCould not resume the Software Factory: {error}. Retry the activation to clear the rollout pause.").into()),
    }
}

fn factory_issue(action: FactoryAction) -> Result<bool> {
    let read = || -> Result<bool> {
        Ok(output(
            "timeout",
            &[
                "20",
                "gh",
                "api",
                FACTORY_LABELS,
                "--paginate",
                "--jq",
                ".[].name",
            ],
        )?
        .lines()
        .any(|label| label == "pause"))
    };
    let apply = |args: &[&str], expected: bool| -> Result<bool> {
        let mut last_error = "Factory pause label did not reach the requested state".to_string();
        for _ in 0..3 {
            let change = output("timeout", args);
            match read() {
                Ok(paused) if paused == expected => return Ok(paused),
                Ok(_) => {
                    if let Err(error) = change {
                        last_error = error.to_string();
                    }
                }
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(last_error.into())
    };
    match action {
        FactoryAction::Read => read(),
        FactoryAction::Pause => apply(
            &[
                "20",
                "gh",
                "api",
                FACTORY_LABELS,
                "--method",
                "POST",
                "-f",
                "labels[]=pause",
            ],
            true,
        ),
        FactoryAction::Resume => apply(
            &[
                "20",
                "gh",
                "api",
                &format!("{FACTORY_LABELS}/pause"),
                "--method",
                "DELETE",
                "--silent",
            ],
            false,
        ),
    }
}

fn reject_waiting_turns(runs: &[Value]) -> Result<()> {
    let waiting: Vec<_> = runs
        .iter()
        .filter(|run| run["status"] == "waiting")
        .cloned()
        .collect();
    if waiting.is_empty() {
        return Ok(());
    }
    Err(format!(
        "Resolve the turns waiting for a reply before retrying the rollout:\n{}",
        describe_runs(&waiting)
    )
    .into())
}

fn turns(hosts: &[Host], ver: &str) -> Result<Vec<Value>> {
    let mut runs = Vec::new();
    for host in hosts {
        let active: Vec<Value> = serde_json::from_str(&host.request(ver, &["host-active"])?)?;
        runs.extend(active.into_iter().map(|mut run| {
            run["host"] = host.name.into();
            run
        }));
    }
    Ok(runs)
}

pub fn coordinate(operation: &str, ver: &str, activation: Activation) -> Result<()> {
    let release = Release::new(release_path(ver)?, ver)?;
    let hosts = Host::inventory();
    drain::install_signal_handlers();
    for host in &hosts {
        host.install_helper(&release, ver)?;
    }
    let runner = fs::read(release.verify_file(RUNNER)?)?;
    let source = release.source();
    if operation == "fleet-verify" {
        return verify_fleet(&hosts, &runner, ver, source);
    }
    if !is_activation(operation) && operation != "fleet-stage" {
        return Err("Unexpected rollout operation".into());
    }
    for host in &hosts {
        if drain::interrupted() {
            return Err("Rollout cancelled during staging".into());
        }
        host.stage(&release, ver)?;
    }
    if operation == "fleet-stage" {
        println!(
            "R staged {ver} on: {}",
            hosts
                .iter()
                .map(|host| host.name)
                .collect::<Vec<_>>()
                .join(", ")
        );
        return Ok(());
    }
    with_factory_pause(
        &archive_root()?.join(".factory-pause"),
        factory_issue,
        |switching| activate_fleet(&release, &hosts, &runner, ver, activation, switching),
    )?;
    println!("Fleet complete: {ver}");
    Ok(())
}

fn activate_fleet(
    release: &Release,
    hosts: &[Host],
    runner: &[u8],
    ver: &str,
    activation: Activation,
    mark_switching: &dyn Fn() -> Result<()>,
) -> Result<()> {
    let source = release.source();
    let owner = format!("fleet:{ver}:r:{}:{}", std::process::id(), now_ms());
    let local = drain::LocalHost::current(COORDINATOR)?;
    let remotes: Vec<_> = hosts
        .iter()
        .filter(|host| !host.local())
        .map(|host| drain::RemoteHost {
            name: host.name,
            target: host.target.clone(),
            helper: host.helper(ver),
            desktop: host.desktop(),
        })
        .collect();
    let mut drain_hosts: Vec<&dyn DrainHost> =
        remotes.iter().map(|host| host as &dyn DrainHost).collect();
    if hosts.iter().any(Host::local) {
        drain_hosts.push(&local);
    }

    let all_current = hosts
        .iter()
        .map(|host| host.current(ver, source))
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .all(|active| active);
    if all_current {
        verify_fleet(hosts, runner, ver, source)?;
        return write_receipt(release, hosts, ver, false);
    }
    reject_waiting_turns(&turns(hosts, ver)?)?;
    if !activation.drains() {
        for host in hosts {
            let check = if host.desktop() {
                "host-desktop-idle"
            } else {
                "host-idle"
            };
            host.request(ver, &[check, "--version", ver])?;
        }
    }
    println!("R is pausing new turns before activating {ver}.");
    let timeout = if activation.drains() {
        activation.idle_timeout
    } else {
        Some(0)
    };
    let result = drain::drain_and_activate(
        &drain_hosts,
        &owner,
        timeout,
        &drain::SystemClock,
        &drain::interrupted,
        &mut || {
            // A reboot can remove an unused staged runtime. Refill it from R before switching anything.
            for host in hosts {
                host.stage(release, ver)?;
            }
            reject_waiting_turns(&turns(hosts, ver)?)?;
            if drain::interrupted() {
                return Err("Cancelled before switching".into());
            }
            let mut switching = false;
            for host in hosts {
                if host.current(ver, source)? {
                    continue;
                }
                let hold = drain_hosts
                    .iter()
                    .find(|hold| hold.name() == host.name)
                    .ok_or("Missing host hold")?;
                hold.hold(&owner, drain::ACTIVATION_GRACE_SECONDS)?;
                reject_waiting_turns(&turns(std::slice::from_ref(host), ver)?)?;
                if !switching {
                    mark_switching()?;
                    switching = true;
                }
                let action = if host.desktop() {
                    "host-desktop-activate"
                } else {
                    "host-activate"
                };
                println!(
                    "{}: {}",
                    host.name,
                    host.request(ver, &[action, "--version", ver, "--owner", &owner])?
                );
            }
            verify_fleet(hosts, runner, ver, source)?;
            write_receipt(release, hosts, ver, activation.drains())
        },
    )?;
    match result {
        drain::DrainEnd::Activated => Ok(()),
        drain::DrainEnd::TimedOut(waiting) => Err(format!(
            "Timed out; nothing switched. Waiting for {}",
            waiting.join(", ")
        )
        .into()),
        drain::DrainEnd::Cancelled(reason) => {
            Err(format!("Cancelled before switching: {reason}").into())
        }
    }
}

fn write_receipt(release: &Release, hosts: &[Host], ver: &str, drained: bool) -> Result<()> {
    let path = release.path.join("fleet-complete.json");
    let temporary = path.with_extension("tmp");
    fs::write(
        &temporary,
        serde_json::to_vec_pretty(&json!({
            "version": ver,
            "hosts": hosts.iter().map(|host| host.name).collect::<Vec<_>>(),
            "source": release.manifest["source"],
            "drained": drained,
            "interrupted": [],
        }))?,
    )?;
    fs::rename(temporary, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const VERSION: &str = "1.2.3-preview.20261201.1";

    #[test]
    fn factory_pause_is_released_only_when_owned_and_safe_to_resume() {
        use FactoryAction::{Pause, Read, Resume};

        for (manual, switches, fails, expected, remaining) in [
            (false, true, false, vec![Read, Pause, Resume], false),
            (false, false, true, vec![Read, Pause, Resume], false),
            (false, true, true, vec![Read, Pause], true),
            (true, true, false, vec![Read], true),
        ] {
            let dir = crate::tests::temporary("factory-pause");
            let state = dir.join(".factory-pause");
            let paused = Cell::new(manual);
            let actions = RefCell::new(Vec::new());
            let control = |action| {
                actions.borrow_mut().push(action);
                match action {
                    Read => {}
                    Pause => paused.set(true),
                    Resume => paused.set(false),
                }
                Ok(paused.get())
            };
            let result = with_factory_pause(&state, control, |switching| {
                assert!(paused.get(), "the factory must pause before activation");
                if switches {
                    switching()?;
                }
                if fails {
                    Err("activation failed".into())
                } else {
                    Ok(())
                }
            });
            assert_eq!(result.is_err(), fails);
            assert_eq!(*actions.borrow(), expected);
            assert_eq!(paused.get(), remaining);
            assert_eq!(state.exists(), remaining && !manual);

            if switches && fails {
                assert!(
                    with_factory_pause(&state, control, |_| Err("preflight failed".into()))
                        .is_err()
                );
                assert!(paused.get());
                with_factory_pause(&state, control, |_| Ok(())).unwrap();
                assert!(!paused.get());
                assert!(!state.exists());
            }
            fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn waiting_turn_blocks_the_switch_and_names_the_thread() {
        let running = json!({"status":"running", "host":"m3", "threadId":"turn-1"});
        let waiting = json!({"status":"waiting", "host":"m5", "threadId":"turn-2", "title":"Need a decision"});
        assert!(reject_waiting_turns(std::slice::from_ref(&running)).is_ok());
        let error = reject_waiting_turns(&[running, waiting])
            .unwrap_err()
            .to_string();
        assert!(error.contains("m5 turn-2 [waiting] Need a decision"));
        assert!(!error.contains("turn-1"));
    }

    fn upload(parent: &Path, name: &str, body: &str) -> Release {
        let path = parent.join(name);
        fs::create_dir(&path).unwrap();
        let files = file_names(&desktop_zip(VERSION))
            .map(|name| {
                let artifact = path.join(name);
                fs::write(&artifact, body).unwrap();
                (name.to_string(), digest(&artifact).unwrap())
            })
            .into_iter()
            .collect::<BTreeMap<_, _>>();
        fs::write(
            path.join(MANIFEST),
            json!({
                "version": VERSION,
                "source": "a".repeat(40),
                "upstream": "v1.2.3-nightly.20261201.1",
                "files": files,
            })
            .to_string(),
        )
        .unwrap();
        Release::new(path, VERSION).unwrap()
    }

    #[test]
    fn release_is_visible_only_after_all_files_are_verified_and_cannot_be_replaced() {
        let dir = crate::tests::temporary("archive");
        let target = dir.join(VERSION);
        let broken = upload(&dir, ".upload-broken", "first");
        fs::write(broken.path.join(MAC_RUNTIME), "partial").unwrap();
        assert!(publish_release(&broken, &target, VERSION).is_err());
        assert!(!target.exists());
        let release = upload(&dir, ".upload-first", "first");
        publish_release(&release, &target, VERSION).unwrap();
        let identical = upload(&dir, ".upload-identical", "first");
        publish_release(&identical, &target, VERSION).unwrap();
        assert!(!identical.path.exists());
        let changed = upload(&dir, ".upload-conflict", "second");
        assert!(publish_release(&changed, &target, VERSION).is_err());
        assert_eq!(
            fs::read_to_string(target.join(MAC_RUNTIME)).unwrap(),
            "first"
        );
        assert!(target.join(desktop_zip(VERSION)).is_file());
        fs::remove_dir_all(dir).unwrap();
    }
}
