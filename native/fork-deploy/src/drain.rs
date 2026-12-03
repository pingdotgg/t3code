use crate::{Result, executing_turns_at, home, now_ms, output, quote, sqlite_has_writer, ssh};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

const HOLD_FILE: &str = "turn-admission-hold.json";
const POLL_INTERVAL: Duration = Duration::from_secs(10);
/// Holds are renewed every poll and cover activation; a dead deploy restores admission once this passes.
pub const ACTIVATION_GRACE_SECONDS: u64 = 900;
pub const MAX_WAIT_SECONDS: u64 = 4 * 60 * 60;

static INTERRUPTED: AtomicBool = AtomicBool::new(false);
extern "C" fn on_signal(_: i32) {
    INTERRUPTED.store(true, Ordering::SeqCst);
}
unsafe extern "C" {
    fn signal(signum: i32, handler: extern "C" fn(i32)) -> usize;
}
pub fn install_signal_handlers() {
    const SIGINT: i32 = 2;
    const SIGTERM: i32 = 15;
    // SAFETY: the handler only stores to an atomic, which is async-signal-safe.
    unsafe {
        signal(SIGINT, on_signal);
        signal(SIGTERM, on_signal);
    }
}
pub fn interrupted() -> bool {
    INTERRUPTED.load(Ordering::SeqCst)
}

fn read_hold(path: &Path) -> Option<(String, u64)> {
    let value: Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    Some((
        value["owner"].as_str()?.to_string(),
        value["expiresAtMs"].as_u64()?,
    ))
}

/// A hard link is an atomic create, so two rollouts cannot both believe they own the hold.
pub fn acquire_hold(path: &Path, owner: &str, ttl_seconds: u64, now: u64) -> Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(
        &temporary,
        json!({"owner": owner, "expiresAtMs": now + ttl_seconds * 1000}).to_string(),
    )?;
    let result = (|| -> Result<()> {
        for _ in 0..2 {
            match fs::hard_link(&temporary, path) {
                Ok(()) => return Ok(()),
                Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => {
                    return Err(error.into());
                }
                Err(_) => {}
            }
            match read_hold(path) {
                Some((current, expires)) if expires > now && current != owner => {
                    return Err(format!("Another rollout is in progress: {current}").into());
                }
                Some((current, expires)) if expires > now && current == owner => {
                    fs::rename(&temporary, path)?;
                    return Ok(());
                }
                _ => fs::remove_file(path)?,
            }
        }
        Err("Could not claim the turn admission hold".into())
    })();
    let _ = fs::remove_file(&temporary);
    result
}

pub fn holds(path: &Path, owner: &str, now: u64) -> bool {
    read_hold(path).is_some_and(|(current, expires)| current == owner && expires > now)
}
/// Only the owner can restore admission, so a late cleanup cannot end another rollout's hold.
pub fn release_hold(path: &Path, owner: &str) -> Result<()> {
    if read_hold(path).is_some_and(|(current, _)| current == owner) {
        fs::remove_file(path)?;
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
pub enum Probe {
    Active(u64),
    HoldLost,
}

/// Every commit that passed the old gate holds SQLite's write lock until it finishes. Taking the
/// lock once after the hold exists means any later commit sees the hold, so the count is final.
pub fn probe_at(hold: &Path, db: &Path, owner: &str, now: u64) -> Result<Probe> {
    if !holds(hold, owner, now) {
        return Ok(Probe::HoldLost);
    }
    if sqlite_has_writer(db) {
        output(
            "sqlite3",
            &[
                "-cmd",
                ".timeout 30000",
                crate::s(db),
                "BEGIN IMMEDIATE; COMMIT;",
            ],
        )?;
    }
    Ok(Probe::Active(executing_turns_at(db)?))
}

pub trait DrainHost {
    fn name(&self) -> &str;
    fn hold(&self, owner: &str, ttl_seconds: u64) -> Result<()>;
    fn release(&self, owner: &str) -> Result<()>;
    fn probe(&self, owner: &str) -> Result<Probe>;
}

pub struct LocalHost {
    pub name: String,
    pub state_dir: PathBuf,
}
impl LocalHost {
    pub fn current(name: &str) -> Result<Self> {
        Ok(Self {
            name: name.into(),
            state_dir: home()?.join(".t3/userdata"),
        })
    }
    pub fn hold_path(&self) -> PathBuf {
        self.state_dir.join(HOLD_FILE)
    }
}
impl DrainHost for LocalHost {
    fn name(&self) -> &str {
        &self.name
    }
    fn hold(&self, owner: &str, ttl_seconds: u64) -> Result<()> {
        acquire_hold(&self.hold_path(), owner, ttl_seconds, now_ms())
    }
    fn release(&self, owner: &str) -> Result<()> {
        release_hold(&self.hold_path(), owner)
    }
    fn probe(&self, owner: &str) -> Result<Probe> {
        probe_at(
            &self.hold_path(),
            &self.state_dir.join("statev2.sqlite"),
            owner,
            now_ms(),
        )
    }
}

pub struct RemoteHost {
    pub name: &'static str,
    pub target: String,
    pub helper: String,
    pub desktop: bool,
}
impl RemoteHost {
    fn command(&self, args: &[&str]) -> Result<String> {
        ssh(
            &self.target,
            &std::iter::once(self.helper.as_str())
                .chain(args.iter().copied())
                .map(quote)
                .collect::<Vec<_>>()
                .join(" "),
        )
    }
}
impl DrainHost for RemoteHost {
    fn name(&self) -> &str {
        self.name
    }
    fn hold(&self, owner: &str, ttl_seconds: u64) -> Result<()> {
        let ttl = ttl_seconds.to_string();
        self.command(&["host-hold", "--owner", owner, "--ttl-seconds", &ttl])?;
        Ok(())
    }
    fn release(&self, owner: &str) -> Result<()> {
        self.command(&["host-release", "--owner", owner])?;
        Ok(())
    }
    fn probe(&self, owner: &str) -> Result<Probe> {
        let mut args = vec!["host-probe", "--owner", owner];
        if self.desktop {
            args.push("--desktop");
        }
        parse_probe(&self.command(&args)?)
    }
}
pub fn format_probe(probe: &Probe) -> String {
    match probe {
        Probe::Active(count) => count.to_string(),
        Probe::HoldLost => "hold-lost".into(),
    }
}
fn parse_probe(text: &str) -> Result<Probe> {
    if text == "hold-lost" {
        return Ok(Probe::HoldLost);
    }
    Ok(Probe::Active(text.parse()?))
}

pub trait Clock {
    fn now_ms(&self) -> u64;
    fn sleep(&self, duration: Duration);
}
pub struct SystemClock;
impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        now_ms()
    }
    fn sleep(&self, duration: Duration) {
        thread::sleep(duration);
    }
}

#[derive(Debug, PartialEq)]
pub enum DrainEnd {
    Activated,
    TimedOut(Vec<String>),
    Cancelled(String),
}

/// Pauses new turns on every host at once, then waits for the turns already running to finish.
/// Work an admitted turn depends on still starts, and a run waiting on a person does not hold the
/// switch. Without a timeout it waits as long as turns run. Every path that does not activate
/// restores admission; a probe that cannot prove a host idle counts as busy.
pub fn drain_and_activate(
    hosts: &[&dyn DrainHost],
    owner: &str,
    timeout_seconds: Option<u64>,
    clock: &dyn Clock,
    cancelled: &dyn Fn() -> bool,
    activate: &mut dyn FnMut() -> Result<()>,
) -> Result<DrainEnd> {
    let ttl = ACTIVATION_GRACE_SECONDS;
    // Release checks the owner, so releasing a host this rollout never held changes nothing.
    let release_all = || {
        for host in hosts {
            if let Err(error) = host.release(owner) {
                eprintln!(
                    "Could not end the hold on {}; it expires by itself within {ttl} seconds: {error}",
                    host.name()
                );
            }
        }
    };
    let deadline = timeout_seconds.map(|seconds| clock.now_ms() + seconds * 1000);
    let mut reported = String::new();
    loop {
        if cancelled() {
            release_all();
            return Ok(DrainEnd::Cancelled("interrupted".into()));
        }
        let mut waiting = Vec::new();
        let mut held = Vec::new();
        for host in hosts {
            match host.hold(owner, ttl) {
                Ok(()) => held.push(host),
                Err(error)
                    if error
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(|error| error.kind() == std::io::ErrorKind::NotConnected) =>
                {
                    waiting.push(format!("{}: {error}", host.name()))
                }
                Err(error) => {
                    release_all();
                    return Err(error);
                }
            }
        }
        let mut lost = None;
        for host in held {
            match host.probe(owner) {
                Ok(Probe::Active(0)) => {}
                Ok(Probe::Active(count)) => waiting.push(format!("{}: {count}", host.name())),
                Ok(Probe::HoldLost) => lost = Some(host.name().to_string()),
                Err(error) => waiting.push(format!("{}: {error}", host.name())),
            }
        }
        if cancelled() {
            release_all();
            return Ok(DrainEnd::Cancelled("interrupted".into()));
        }
        if let Some(name) = lost {
            release_all();
            return Ok(DrainEnd::Cancelled(format!("the hold on {name} ended")));
        }
        if waiting.is_empty() {
            let end = activate().map(|()| DrainEnd::Activated);
            release_all();
            return end;
        }
        if deadline.is_some_and(|deadline| clock.now_ms() >= deadline) {
            release_all();
            return Ok(DrainEnd::TimedOut(waiting));
        }
        let status = waiting.join(", ");
        if status != reported {
            println!("New turns paused; waiting for running turns ({status})");
            reported = status;
        }
        clock.sleep(POLL_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        io::{BufRead, BufReader, Write},
        process::{Command, Stdio},
        sync::mpsc,
    };

    const RUNS: &str = "CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, title TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT); CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT);";

    struct FakeHost {
        name: &'static str,
        probes: RefCell<Vec<Result<Probe>>>,
        log: RefCell<Vec<String>>,
        refuse_hold: bool,
        offline_holds: Cell<usize>,
    }
    fn fake(name: &'static str, probes: Vec<Result<Probe>>) -> FakeHost {
        FakeHost {
            name,
            probes: RefCell::new(probes),
            log: RefCell::new(vec![]),
            refuse_hold: false,
            offline_holds: Cell::new(0),
        }
    }
    impl DrainHost for FakeHost {
        fn name(&self) -> &str {
            self.name
        }
        fn hold(&self, _: &str, _: u64) -> Result<()> {
            if self.offline_holds.get() > 0 {
                self.offline_holds.set(self.offline_holds.get() - 1);
                return Err(
                    std::io::Error::new(std::io::ErrorKind::NotConnected, "ssh down").into(),
                );
            }
            if self.refuse_hold {
                return Err("refused".into());
            }
            self.log.borrow_mut().push("hold".into());
            Ok(())
        }
        fn release(&self, _: &str) -> Result<()> {
            self.log.borrow_mut().push("release".into());
            Ok(())
        }
        fn probe(&self, _: &str) -> Result<Probe> {
            self.log.borrow_mut().push("probe".into());
            self.next()
        }
    }
    impl FakeHost {
        fn next(&self) -> Result<Probe> {
            let mut probes = self.probes.borrow_mut();
            if probes.len() > 1 {
                probes.remove(0)
            } else {
                match &probes[0] {
                    Ok(Probe::Active(count)) => Ok(Probe::Active(*count)),
                    Ok(Probe::HoldLost) => Ok(Probe::HoldLost),
                    Err(error) => Err(error.to_string().into()),
                }
            }
        }
    }
    struct FakeClock(Cell<u64>);
    impl Clock for FakeClock {
        fn now_ms(&self) -> u64 {
            self.0.get()
        }
        fn sleep(&self, duration: Duration) {
            self.0.set(self.0.get() + duration.as_millis() as u64);
        }
    }

    fn run_drain(hosts: &[&dyn DrainHost], timeout: Option<u64>) -> (Result<DrainEnd>, u32) {
        let clock = FakeClock(Cell::new(0));
        let mut activations = 0;
        let end = drain_and_activate(hosts, "owner", timeout, &clock, &|| false, &mut || {
            activations += 1;
            Ok(())
        });
        (end, activations)
    }

    #[test]
    fn pauses_every_host_first_then_activates_once_the_last_turn_ends() {
        let m5 = fake("m5", vec![Ok(Probe::Active(2)), Ok(Probe::Active(0))]);
        let j = fake(
            "j",
            vec![
                Ok(Probe::Active(1)),
                Ok(Probe::Active(1)),
                Ok(Probe::Active(0)),
            ],
        );
        let (end, activations) = run_drain(&[&m5, &j], Some(60));
        assert_eq!(end.unwrap(), DrainEnd::Activated);
        assert_eq!(activations, 1);
        assert_eq!(
            *j.log.borrow(),
            ["hold", "probe", "hold", "probe", "hold", "probe", "release"],
            "new turns are paused from the first poll and the hold is renewed while waiting"
        );
    }
    #[test]
    fn without_a_timeout_it_waits_as_long_as_turns_run() {
        let mut probes: Vec<Result<Probe>> = (0..2_000).map(|_| Ok(Probe::Active(1))).collect();
        probes.push(Ok(Probe::Active(0)));
        let r = fake("r", probes);
        let (end, activations) = run_drain(&[&r], None);
        assert_eq!(end.unwrap(), DrainEnd::Activated);
        assert_eq!(activations, 1);
    }
    #[test]
    fn a_rebooting_host_keeps_the_rollout_waiting_until_it_can_be_held_again() {
        let m5 = fake("m5", vec![Ok(Probe::Active(0))]);
        let r = fake("r", vec![Ok(Probe::Active(0))]);
        m5.offline_holds.set(2);
        let (end, activations) = run_drain(&[&r, &m5], None);
        assert_eq!(end.unwrap(), DrainEnd::Activated);
        assert_eq!(activations, 1);
        assert_eq!(*m5.log.borrow(), ["hold", "probe", "release"]);
        assert_eq!(
            *r.log.borrow(),
            ["hold", "probe", "hold", "probe", "hold", "probe", "release"]
        );
    }
    #[test]
    fn timeout_never_activates_and_restores_admission() {
        let m5 = fake("m5", vec![Ok(Probe::Active(0))]);
        let j = fake("j", vec![Ok(Probe::Active(3))]);
        let (end, activations) = run_drain(&[&m5, &j], Some(30));
        assert_eq!(end.unwrap(), DrainEnd::TimedOut(vec!["j: 3".into()]));
        assert_eq!(activations, 0);
        for host in [&m5, &j] {
            assert_eq!(host.log.borrow().last().unwrap(), "release");
        }
    }
    #[test]
    fn an_unreadable_host_counts_as_busy() {
        let j = fake("j", vec![Err("ssh down".into())]);
        let (end, activations) = run_drain(&[&j], Some(20));
        assert_eq!(end.unwrap(), DrainEnd::TimedOut(vec!["j: ssh down".into()]));
        assert_eq!(activations, 0);
    }
    #[test]
    fn a_removed_hold_cancels_without_activating() {
        let m5 = fake("m5", vec![Ok(Probe::Active(0))]);
        let j = fake("j", vec![Ok(Probe::HoldLost)]);
        let (end, activations) = run_drain(&[&m5, &j], Some(60));
        assert_eq!(
            end.unwrap(),
            DrainEnd::Cancelled("the hold on j ended".into())
        );
        assert_eq!(activations, 0);
        assert_eq!(m5.log.borrow().last().unwrap(), "release");
    }
    #[test]
    fn a_signal_cancels_without_activating_and_restores_admission() {
        let m5 = fake("m5", vec![Ok(Probe::Active(1))]);
        let clock = FakeClock(Cell::new(0));
        let polls = Cell::new(0);
        let cancelled = || {
            polls.set(polls.get() + 1);
            polls.get() > 2
        };
        let mut activate = || -> Result<()> { panic!("must not activate") };
        let end = drain_and_activate(&[&m5], "owner", None, &clock, &cancelled, &mut activate);
        assert_eq!(end.unwrap(), DrainEnd::Cancelled("interrupted".into()));
        assert_eq!(m5.log.borrow().last().unwrap(), "release");
    }
    #[test]
    fn a_refused_hold_releases_earlier_hosts_without_waiting() {
        let m5 = fake("m5", vec![Ok(Probe::Active(0))]);
        let mut j = fake("j", vec![Ok(Probe::Active(0))]);
        j.refuse_hold = true;
        let (end, activations) = run_drain(&[&m5, &j], Some(60));
        assert!(end.is_err());
        assert_eq!(activations, 0);
        assert_eq!(*m5.log.borrow(), vec!["hold", "release"]);
    }
    #[test]
    fn a_failed_activation_still_restores_admission() {
        let m5 = fake("m5", vec![Ok(Probe::Active(0))]);
        let clock = FakeClock(Cell::new(0));
        let mut activate = || -> Result<()> { Err("activation failed".into()) };
        let end = drain_and_activate(&[&m5], "owner", Some(60), &clock, &|| false, &mut activate);
        assert!(end.is_err());
        assert_eq!(m5.log.borrow().last().unwrap(), "release");
    }

    #[test]
    fn hold_ownership_expiry_and_probe_results() {
        let dir = crate::tests::temporary("hold");
        let hold = dir.join(HOLD_FILE);
        let db = dir.join("absent.sqlite");
        acquire_hold(&hold, "a", 10, 1_000).unwrap();
        assert!(acquire_hold(&hold, "b", 10, 2_000).is_err());
        acquire_hold(&hold, "a", 20, 2_000).unwrap();
        assert_eq!(read_hold(&hold).unwrap(), ("a".to_string(), 22_000));
        assert_eq!(probe_at(&hold, &db, "b", 2_000).unwrap(), Probe::HoldLost);
        assert_eq!(probe_at(&hold, &db, "a", 22_000).unwrap(), Probe::HoldLost);
        release_hold(&hold, "b").unwrap();
        assert!(hold.exists());
        acquire_hold(&hold, "b", 10, 22_000).unwrap();
        release_hold(&hold, "b").unwrap();
        assert!(!hold.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    /// The commit that won the race is still writing when the hold appears: the probe must wait
    /// for it and count its run rather than report idle.
    #[test]
    fn probe_waits_for_a_commit_that_passed_the_gate_before_the_hold() {
        let dir = crate::tests::temporary("race");
        let db = dir.join("statev2.sqlite");
        let hold = dir.join(HOLD_FILE);
        crate::run(
            "sqlite3",
            &[crate::s(&db), &format!("PRAGMA journal_mode=WAL; {RUNS}")],
        )
        .unwrap();
        let mut writer = Command::new("sqlite3")
            .arg(&db)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = writer.stdin.take().unwrap();
        writeln!(
            stdin,
            "BEGIN IMMEDIATE; INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 't', 'starting', '{{}}'); SELECT 'ready';"
        )
        .unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        BufReader::new(writer.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line.trim(), "ready");

        acquire_hold(&hold, "owner", 60, now_ms()).unwrap();
        let (sent, received) = mpsc::channel();
        let (probe_hold, probe_db) = (hold.clone(), db.clone());
        let probing = thread::spawn(move || {
            let result = probe_at(&probe_hold, &probe_db, "owner", now_ms()).unwrap();
            sent.send(result).unwrap();
        });
        assert!(
            received.recv_timeout(Duration::from_millis(300)).is_err(),
            "the probe must wait for the open write transaction"
        );
        writeln!(stdin, "COMMIT;").unwrap();
        drop(stdin);
        writer.wait().unwrap();
        assert_eq!(received.recv().unwrap(), Probe::Active(1));
        probing.join().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    /// Real hold file and database, with a simulated activation.
    #[test]
    fn local_drain_activates_only_after_the_last_run_finishes() {
        let dir = crate::tests::temporary("local");
        let db = dir.join("statev2.sqlite");
        crate::run(
            "sqlite3",
            &[
                crate::s(&db),
                &format!(
                    "PRAGMA journal_mode=WAL; {RUNS} INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 't', 'running', '{{}}'), ('run-2', 'asks', 'waiting', '{{}}');"
                ),
            ],
        )
        .unwrap();
        let host = LocalHost {
            name: "m5".into(),
            state_dir: dir.clone(),
        };
        struct FinishingClock<'a>(&'a Path, Cell<u64>);
        impl Clock for FinishingClock<'_> {
            fn now_ms(&self) -> u64 {
                self.1.get()
            }
            fn sleep(&self, duration: Duration) {
                assert!(
                    self.0.with_file_name(HOLD_FILE).exists(),
                    "new turns stay paused while a run is active"
                );
                self.1.set(self.1.get() + duration.as_millis() as u64);
                crate::run(
                    "sqlite3",
                    &[
                        crate::s(self.0),
                        "UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE status = 'running';",
                    ],
                )
                .unwrap();
            }
        }
        let clock = FinishingClock(&db, Cell::new(0));
        let hold = host.hold_path();
        let activated = Cell::new(0);
        let mut activate = || -> Result<()> {
            assert!(hold.exists(), "turns stay held through activation");
            assert_eq!(
                executing_turns_at(&db)?,
                0,
                "a run waiting on a person does not block"
            );
            activated.set(activated.get() + 1);
            Ok(())
        };
        let end = drain_and_activate(
            &[&host],
            "owner",
            Some(60),
            &clock,
            &|| false,
            &mut activate,
        );
        assert_eq!(end.unwrap(), DrainEnd::Activated);
        assert_eq!(activated.get(), 1);
        assert!(!hold.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
