//! Embedded `laravel-rust` application backed by `<state-dir>/app.sqlite`.
//!
//! Keeps application CRUD, models, migrations, and Laravel HTTP routes separate from
//! `engine.sqlite`, so streaming agent turns and application tables never contend.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};

use laravel::{
    Application,
    config::{Env, database::ConnectionConfig},
    crypt::{Cipher, Encrypter},
    db::{
        DatabaseManager,
        sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous},
    },
    http::middleware::{
        ConvertEmptyStringsToNull, HandleCors, SecurityHeaders, SpoofMethods, TrimStrings,
        TrustHosts,
    },
    testing::MakesConsoleRequests as _,
};

/// Persistent `APP_KEY` file in the server state directory (`0600`).
pub const APP_KEY_FILE: &str = "laravel-app.key";

/// Dedicated SQLite database for `laravel-rust` models and tables.
pub const APP_DB_FILE: &str = "app.sqlite";

/// Optional callback that registers Laravel routes during [`AppHandle::boot_with_options`].
pub type RouteConfigurator = Box<dyn FnOnce(&mut laravel::routing::Routing) + Send>;

/// Errors returned while booting or migrating the embedded Laravel application.
#[derive(Debug, thiserror::Error)]
pub enum LaravelAppError {
    #[error("cannot prepare state directory or APP_KEY file: {0}")]
    Io(#[from] io::Error),
    #[error("background task failed while preparing Laravel state: {0}")]
    Join(String),
    #[error("cannot configure Laravel application: {0}")]
    Startup(#[from] laravel::foundation::StartupError),
    #[error("cannot boot Laravel application: {0}")]
    Boot(String),
    #[error("Laravel migrations failed (exit {code}): {output}")]
    Migrate { code: u8, output: String },
}

/// Container service holding the process's [`crate::auth::AuthStore`] once opened.
#[derive(Clone, Debug, Default)]
pub struct AuthStoreSlot(Arc<OnceLock<Arc<crate::auth::AuthStore>>>);

impl AuthStoreSlot {
    pub fn get(&self) -> Option<&Arc<crate::auth::AuthStore>> {
        self.0.get()
    }

    pub fn set(&self, store: Arc<crate::auth::AuthStore>) {
        let _ = self.0.set(store);
    }
}

/// Container service holding the process's [`crate::AppState`] once constructed, breaking the
/// boot-order cycle between [`AppHandle`] (booted early for `app.sqlite`) and [`crate::AppState`]
/// (constructed after the engine and method table are ready).
#[derive(Clone, Debug, Default)]
pub struct LateAppState(Arc<OnceLock<crate::AppState>>);

impl LateAppState {
    pub fn get(&self) -> Option<&crate::AppState> {
        self.0.get()
    }

    pub fn set(&self, state: crate::AppState) {
        let _ = self.0.set(state);
    }
}

/// Clonable handle to the booted `laravel-rust` [`Application`].
///
/// Stored in [`crate::methods::Deps`] so RPC methods and background tasks can enter
/// [`AppHandle::scope`] to use Laravel models, database queries, and services, and so
/// [`crate::http::router`] can mount the Laravel router alongside existing `conn-server` routes.
#[derive(Clone, Debug)]
pub struct AppHandle {
    app: Application,
    db_path: PathBuf,
    key_path: PathBuf,
    auth_slot: AuthStoreSlot,
    state_slot: LateAppState,
    /// Test-only: route DB operations through an unpaused helper runtime so `#[tokio::test(start_paused = true)]`
    /// tests do not trip SQLx's `acquire_timeout` or Laravel's connection-parking sweep timer.
    #[cfg(test)]
    use_test_runtime: bool,
}

#[cfg(test)]
fn paused_test_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: std::sync::LazyLock<tokio::runtime::Runtime> = std::sync::LazyLock::new(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("build test DB runtime")
    });
    &RUNTIME
}

#[cfg(test)]
fn run_on_test_runtime<T: Send>(future: impl std::future::Future<Output = T> + Send) -> T {
    std::thread::scope(|scope| {
        scope
            .spawn(|| paused_test_runtime().block_on(future))
            .join()
            .expect("test DB runtime thread")
    })
}

impl AppHandle {
    /// Boots the embedded Laravel application for `state_dir`, persisting `APP_KEY` at
    /// `<state-dir>/laravel-app.key` (unless `APP_KEY` is set in the process environment),
    /// forwarding `APP_PREVIOUS_KEYS` when present, opening `<state-dir>/app.sqlite`, and
    /// running pending migrations programmatically.
    pub async fn boot(state_dir: &Path) -> Result<Self, LaravelAppError> {
        Self::boot_with_keys(
            state_dir,
            std::env::var("APP_KEY").ok(),
            std::env::var("APP_PREVIOUS_KEYS").ok(),
            None,
        )
        .await
    }

    /// Boots the embedded Laravel application with an explicit `APP_KEY` override and optional
    /// routing callback (used by tests to verify `APP_KEY` overrides and mounted Laravel routes
    /// without mutating process environment variables).
    pub async fn boot_with_options(
        state_dir: &Path,
        app_key_override: Option<String>,
        configure_routing: Option<RouteConfigurator>,
    ) -> Result<Self, LaravelAppError> {
        Self::boot_with_keys(state_dir, app_key_override, None, configure_routing).await
    }

    /// Boots the embedded Laravel application with explicit `APP_KEY` and `APP_PREVIOUS_KEYS`
    /// overrides and an optional routing callback.
    pub async fn boot_with_keys(
        state_dir: &Path,
        app_key_override: Option<String>,
        app_previous_keys_override: Option<String>,
        configure_routing: Option<RouteConfigurator>,
    ) -> Result<Self, LaravelAppError> {
        let state_dir_owned = state_dir.to_path_buf();
        let (app_key, key_path, db_path) = tokio::task::spawn_blocking(move || {
            let (app_key, key_path) =
                load_or_create_app_key(&state_dir_owned, app_key_override.as_deref())?;
            let db_path = state_dir_owned.join(APP_DB_FILE);
            ensure_private_sqlite_file(&db_path)?;
            Ok::<_, io::Error>((app_key, key_path, db_path))
        })
        .await
        .map_err(|error| LaravelAppError::Join(error.to_string()))??;

        let auth_slot = AuthStoreSlot::default();
        let state_slot = LateAppState::default();
        let app = build_application(
            state_dir,
            &db_path,
            app_key,
            app_previous_keys_override,
            auth_slot.clone(),
            state_slot.clone(),
            configure_routing,
        )?;
        app.boot()
            .await
            .map_err(|error| LaravelAppError::Boot(format!("{error:#}")))?;

        let migrate = app.command("migrate --force").await;
        if migrate.exit_code() != 0 {
            let output = format!("{}{}", migrate.output(), migrate.error_output());
            return Err(LaravelAppError::Migrate {
                code: migrate.exit_code(),
                output: output.trim().to_owned(),
            });
        }

        let db_path_for_perms = db_path.clone();
        tokio::task::spawn_blocking(move || tighten_sqlite_sidecar_permissions(&db_path_for_perms))
            .await
            .map_err(|error| LaravelAppError::Join(error.to_string()))??;

        Ok(Self {
            app,
            db_path,
            key_path,
            auth_slot,
            state_slot,
            #[cfg(test)]
            use_test_runtime: false,
        })
    }

    /// Boots `AppHandle` on an isolated unpaused runtime for tests that run with
    /// `#[tokio::test(start_paused = true)]`.
    #[cfg(test)]
    pub(crate) async fn boot_for_paused_test(state_dir: &Path) -> Result<Self, LaravelAppError> {
        let dir = state_dir.to_path_buf();
        let mut handle =
            run_on_test_runtime(async move { Self::boot_with_options(&dir, None, None).await })?;
        handle.use_test_runtime = true;
        Ok(handle)
    }

    /// Runs async work inside the Laravel application context so `laravel::db`, models,
    /// `laravel::crypt`, and `laravel::resolve` work cleanly from RPC methods and background tasks.
    #[cfg(not(test))]
    pub async fn scope<T>(&self, callback: impl AsyncFnOnce() -> T) -> T {
        self.app.scope(callback).await
    }

    /// Runs async work inside the Laravel application context so `laravel::db`, models,
    /// `laravel::crypt`, and `laravel::resolve` work cleanly from RPC methods and background tasks.
    #[cfg(test)]
    pub async fn scope<T: Send, Fut, F>(&self, callback: F) -> T
    where
        F: FnOnce() -> Fut + Send,
        Fut: std::future::Future<Output = T> + Send,
    {
        if self.use_test_runtime {
            return run_on_test_runtime(self.app.scope(async move || callback().await));
        }
        self.app.scope(async move || callback().await).await
    }

    /// Registers the opened [`crate::auth::AuthStore`] in the Laravel container so HTTP
    /// middleware can resolve it via [`AuthStoreSlot`].
    pub fn set_auth_store(&self, store: Arc<crate::auth::AuthStore>) {
        self.auth_slot.set(store);
    }

    /// Registers [`crate::AppState`] in the Laravel container so REST controllers can resolve it
    /// via [`LateAppState`]. Also populates [`AuthStoreSlot`] if not already set.
    pub fn attach_state(&self, state: crate::AppState) {
        self.auth_slot.set(state.auth.clone());
        self.state_slot.set(state);
    }

    /// Returns a cloned Axum router for the Laravel application, ready to mount alongside
    /// `conn-server`'s existing routes.
    pub fn router(&self) -> axum::Router {
        self.app.clone().into_router()
    }

    /// Returns the underlying [`Application`].
    pub const fn app(&self) -> &Application {
        &self.app
    }

    /// Returns the `<state-dir>/app.sqlite` path.
    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Returns the `<state-dir>/laravel-app.key` path.
    pub fn key_path(&self) -> &Path {
        &self.key_path
    }

    /// Gracefully closes the `app.sqlite` database pool during server shutdown.
    pub async fn shutdown(&self) {
        #[cfg(test)]
        if self.use_test_runtime {
            run_on_test_runtime(async {
                let manager = self.app.resolve::<DatabaseManager>().await;
                let _ = tokio::time::timeout(Duration::from_secs(5), manager.shutdown()).await;
            });
            return;
        }
        let manager = self.app.resolve::<DatabaseManager>().await;
        let _ = tokio::time::timeout(Duration::from_secs(5), manager.shutdown()).await;
    }
}

/// Builds a lightweight synchronous Laravel router bound to `state` for unit tests that call
/// [`crate::http::router`] without booting a full [`AppHandle`].
pub(crate) fn router_for_state(state: crate::AppState) -> axum::Router {
    let auth_slot = AuthStoreSlot::default();
    auth_slot.set(state.auth.clone());
    let state_slot = LateAppState::default();
    state_slot.set(state);

    let env = Env::from_iter([
        ("APP_NAME", "conn-server".to_owned()),
        ("APP_ENV", "testing".to_owned()),
        ("APP_DEBUG", "false".to_owned()),
        ("APP_KEY", Encrypter::generate_key(Cipher::Aes256Cbc)),
        ("CACHE_STORE", "memory".to_owned()),
        ("SESSION_DRIVER", "memory".to_owned()),
        ("QUEUE_CONNECTION", "sync".to_owned()),
        ("BROADCAST_CONNECTION", "discard".to_owned()),
        ("MAIL_MAILER", "log".to_owned()),
        ("SMS_SENDER", "log".to_owned()),
        ("FEATURE_STORE", "memory".to_owned()),
        ("WORKFLOW_STORE", "memory".to_owned()),
    ]);

    Application::configure()
        .replace_env(env)
        .with_services(move |registrar| {
            registrar.instance(auth_slot);
            registrar.instance(state_slot);
        })
        .with_middleware(|middleware, _| {
            middleware.remove::<TrustHosts>();
            middleware.trust_proxies(["*"]);
            middleware.remove::<TrimStrings>();
            middleware.remove::<ConvertEmptyStringsToNull>();
            middleware.remove::<SpoofMethods>();
            middleware.remove::<HandleCors>();
            middleware.remove::<SecurityHeaders>();
        })
        .with_routing(|routing, _| {
            crate::http::controllers::register_routes(routing);
        })
        .try_create()
        .expect("build lightweight Laravel router for state")
        .into_router()
}

/// Builds the `laravel::Application` synchronously so the non-`Send` `ApplicationBuilder` is
/// never held across an `.await` point.
fn build_application(
    state_dir: &Path,
    db_path: &Path,
    app_key: String,
    app_previous_keys: Option<String>,
    auth_slot: AuthStoreSlot,
    state_slot: LateAppState,
    configure_routing: Option<RouteConfigurator>,
) -> Result<Application, LaravelAppError> {
    let sqlite_options = SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .pragma("cache_size", "-256")
        .pragma("mmap_size", "0")
        .pragma("foreign_keys", "ON");
    let mut connection = ConnectionConfig::sqlite(sqlite_options);
    connection.max_connections = 4;

    // Isolate the embedded Laravel app from any `.env` file in the server's working
    // directory (which may belong to a user's project).
    let mut env_entries = vec![
        ("APP_NAME", "conn-server".to_owned()),
        ("APP_ENV", "production".to_owned()),
        ("APP_DEBUG", "false".to_owned()),
        ("APP_KEY", app_key),
        ("APP_BASE_PATH", state_dir.to_string_lossy().into_owned()),
        ("DB_CONNECTION", "sqlite".to_owned()),
        ("CACHE_STORE", "memory".to_owned()),
        ("SESSION_DRIVER", "memory".to_owned()),
        ("QUEUE_CONNECTION", "sync".to_owned()),
        ("BROADCAST_CONNECTION", "discard".to_owned()),
        ("MAIL_MAILER", "log".to_owned()),
        ("SMS_SENDER", "log".to_owned()),
        ("FEATURE_STORE", "memory".to_owned()),
        ("WORKFLOW_STORE", "memory".to_owned()),
    ];
    if let Some(previous_keys) = app_previous_keys
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        env_entries.push(("APP_PREVIOUS_KEYS", previous_keys.to_owned()));
    }
    let env = Env::from_iter(env_entries);

    let builder = Application::configure()
        .replace_env(env)
        .with_config(move |config, _| {
            config.database.default = "sqlite".to_owned();
            config.database.add_connection("sqlite", connection);
        })
        .with_services(move |registrar| {
            registrar.instance(auth_slot);
            registrar.instance(state_slot);
            registrar.discover(env!("CARGO_CRATE_NAME"));
        })
        .with_migrations(app_migrations())
        .with_middleware(|middleware, _| {
            // Conn listens on loopback ephemeral ports, Tailscale IPs, LAN IPs, and Orbit
            // proxy hosts; TrustHosts would reject those Host headers with 400 Bad Request.
            middleware.remove::<TrustHosts>();
            middleware.trust_proxies(["*"]);
            middleware.remove::<TrimStrings>();
            middleware.remove::<ConvertEmptyStringsToNull>();
            middleware.remove::<SpoofMethods>();
            middleware.remove::<HandleCors>();
            middleware.remove::<SecurityHeaders>();
        })
        .with_routing(move |routing, _| {
            crate::http::controllers::register_routes(routing);
            if let Some(routing_fn) = configure_routing {
                routing_fn(routing);
            }
        });

    Ok(builder.try_create()?)
}

/// Resolves `APP_KEY` from an explicit env override or loads/generates `<state-dir>/laravel-app.key`.
fn load_or_create_app_key(
    state_dir: &Path,
    env_override: Option<&str>,
) -> io::Result<(String, PathBuf)> {
    fs::create_dir_all(state_dir)?;
    let key_path = state_dir.join(APP_KEY_FILE);
    if let Some(override_key) = env_override.map(str::trim).filter(|key| !key.is_empty()) {
        return Ok((override_key.to_owned(), key_path));
    }
    if key_path.try_exists()? {
        let existing = fs::read_to_string(&key_path)?;
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok((trimmed.to_owned(), key_path));
        }
    }
    let generated = Encrypter::generate_key(Cipher::Aes256Cbc);
    write_new_private_key(&key_path, &generated)
}

/// Atomically creates `<state-dir>/laravel-app.key` (`0600`) without clobbering a key written by
/// a concurrent process. If another process created the file first, reads and returns its key.
fn write_new_private_key(key_path: &Path, generated: &str) -> io::Result<(String, PathBuf)> {
    use std::io::Write as _;

    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    match options.open(key_path) {
        Ok(mut file) => {
            file.write_all(format!("{generated}\n").as_bytes())?;
            file.sync_all()?;
            Ok((generated.to_owned(), key_path.to_path_buf()))
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let existing = fs::read_to_string(key_path)?;
            let trimmed = existing.trim();
            if !trimmed.is_empty() {
                Ok((trimmed.to_owned(), key_path.to_path_buf()))
            } else {
                conn_support::fs::write_private(key_path, format!("{generated}\n").as_bytes())?;
                Ok((generated.to_owned(), key_path.to_path_buf()))
            }
        }
        Err(error) => Err(error),
    }
}

/// Ensures `<state-dir>/app.sqlite` exists with owner-only `0600` permissions before SQLite
/// opens it, and repairs permissions on any pre-existing database or WAL sidecar files.
fn ensure_private_sqlite_file(db_path: &Path) -> io::Result<()> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(db_path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = file;
    tighten_sqlite_sidecar_permissions(db_path)
}

/// Tightens `<state-dir>/app.sqlite` and its live `-wal` / `-shm` sidecars to `0600` on Unix.
fn tighten_sqlite_sidecar_permissions(db_path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for suffix in ["", "-wal", "-shm"] {
            let mut path = db_path.as_os_str().to_os_string();
            path.push(suffix);
            let path = PathBuf::from(path);
            match fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
    }
    #[cfg(not(unix))]
    let _ = db_path;
    Ok(())
}

fn app_migrations() -> laravel::db::Migrations {
    laravel::db::migrations!("database/migrations")
}

/// Builds the synchronous `laravel::Application` for non-`serve` CLI commands.
///
/// Must be called outside any Tokio runtime before invoking [`Application::run`].
pub fn build_cli_application(state_dir: &Path) -> Result<Application, LaravelAppError> {
    let app_key_override = std::env::var("APP_KEY").ok();
    let (app_key, _key_path) = load_or_create_app_key(state_dir, app_key_override.as_deref())?;
    let db_path = state_dir.join(APP_DB_FILE);
    ensure_private_sqlite_file(&db_path)?;

    let sqlite_options = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .pragma("cache_size", "-256")
        .pragma("mmap_size", "0")
        .pragma("foreign_keys", "ON");
    let mut connection = ConnectionConfig::sqlite(sqlite_options);
    connection.max_connections = 4;

    build_cli_app_with_connection(
        state_dir.to_string_lossy().into_owned(),
        app_key,
        connection,
    )
}

/// Builds an ephemeral, read-only `laravel::Application` for CLI `--help` / inspection without
/// touching or creating any files in the state directory.
pub fn build_cli_application_ephemeral() -> Result<Application, LaravelAppError> {
    let app_key = std::env::var("APP_KEY")
        .ok()
        .map(|k| k.trim().to_owned())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| Encrypter::generate_key(Cipher::Aes256Cbc));
    let sqlite_options = SqliteConnectOptions::new().in_memory(true);
    let mut connection = ConnectionConfig::sqlite(sqlite_options);
    connection.max_connections = 1;

    build_cli_app_with_connection(String::new(), app_key, connection)
}

fn build_cli_app_with_connection(
    base_path: String,
    app_key: String,
    connection: ConnectionConfig,
) -> Result<Application, LaravelAppError> {
    let mut pairs = vec![
        ("APP_NAME", "conn-server".to_owned()),
        ("APP_ENV", "production".to_owned()),
        ("APP_DEBUG", "false".to_owned()),
        ("APP_KEY", app_key),
        ("APP_BASE_PATH", base_path),
        ("DB_CONNECTION", "sqlite".to_owned()),
        ("CACHE_STORE", "memory".to_owned()),
        ("SESSION_DRIVER", "memory".to_owned()),
        ("QUEUE_CONNECTION", "sync".to_owned()),
        ("BROADCAST_CONNECTION", "discard".to_owned()),
        ("MAIL_MAILER", "log".to_owned()),
        ("SMS_SENDER", "log".to_owned()),
        ("FEATURE_STORE", "memory".to_owned()),
        ("WORKFLOW_STORE", "memory".to_owned()),
    ];
    if let Ok(previous_keys) = std::env::var("APP_PREVIOUS_KEYS")
        && !previous_keys.trim().is_empty()
    {
        pairs.push(("APP_PREVIOUS_KEYS", previous_keys));
    }

    let env = Env::from_iter(pairs);

    let app = Application::configure()
        .replace_env(env)
        .with_config(move |config, _| {
            config.database.default = "sqlite".to_owned();
            config.database.add_connection("sqlite", connection);
        })
        .with_services(move |registrar| {
            registrar.instance(AuthStoreSlot::default());
            registrar.discover(env!("CARGO_CRATE_NAME"));
        })
        .with_migrations(app_migrations())
        .with_commands(|commands, _| {
            crate::console::register(commands);
        })
        .try_create()?;

    Ok(app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    async fn http_get(addr: std::net::SocketAddr, path: &str, host: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect to test server");
        let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
        stream
            .write_all(request.as_bytes())
            .await
            .expect("write request");
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .await
            .expect("read response");
        response
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "conn-laravel-app-{label}-{}-{}",
                std::process::id(),
                conn_support::uuid_v4()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn app_key_persists_with_0600_permissions_and_env_override_wins() {
        let dir = TempDir::new("app-key");
        let first = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("first boot");
        let key_path = dir.0.join(APP_KEY_FILE);
        assert!(key_path.exists(), "laravel-app.key should be written");
        let stored_key = fs::read_to_string(&key_path)
            .expect("read key file")
            .trim()
            .to_owned();
        assert!(
            stored_key.starts_with("base64:"),
            "generated key should use Laravel base64: format"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(&key_path)
                .expect("key metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "laravel-app.key must have 0600 permissions");
        }
        assert_eq!(
            first.app().config().app.key.as_deref(),
            Some(stored_key.as_str()),
            "booted app should load the generated key"
        );
        first.shutdown().await;

        let second = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("second boot");
        assert_eq!(
            second.app().config().app.key.as_deref(),
            Some(stored_key.as_str()),
            "second boot should reuse persisted key"
        );
        second.shutdown().await;

        let override_key = Encrypter::generate_key(Cipher::Aes256Cbc);
        let overridden = AppHandle::boot_with_options(&dir.0, Some(override_key.clone()), None)
            .await
            .expect("override boot");
        assert_eq!(
            overridden.app().config().app.key.as_deref(),
            Some(override_key.as_str()),
            "APP_KEY override must take precedence over key file"
        );
        let still_on_disk = fs::read_to_string(&key_path)
            .expect("key file unchanged")
            .trim()
            .to_owned();
        assert_eq!(
            still_on_disk, stored_key,
            "APP_KEY override must not overwrite persisted key file"
        );
        overridden.shutdown().await;
    }

    #[tokio::test]
    async fn app_sqlite_auto_migrates_and_reboots_idempotently() {
        let dir = TempDir::new("migrations");
        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("initial boot");
        assert!(
            dir.0.join(APP_DB_FILE).exists(),
            "app.sqlite should be created in state_dir"
        );
        for table in [
            "pull_request_review_guides",
            "test_logins",
            "legacy_imports",
            "annotations",
            "annotation_project_sequences",
            "annotation_tombstones",
            "secret_requests",
            "scheduled_tasks",
            "scheduled_task_webhook_deliveries",
            "scheduled_task_webhook_replay_keys",
            "auth_sessions",
            "pairing_links",
            "auth_spent_t3_pairings",
            "auth_meta",
        ] {
            let has_table = app
                .scope(async || {
                    laravel::db::default_connection()?
                        .schema()
                        .has_table(table)
                        .await
                })
                .await
                .expect("schema check");
            assert!(has_table, "{table} table must be created by auto-migration");
        }
        app.shutdown().await;

        let rebooted = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("idempotent reboot");
        let ran: Vec<String> = rebooted
            .scope(async || -> laravel::Result<Vec<String>> {
                let rows = laravel::db::query!("SELECT migration FROM migrations")
                    .select()
                    .await?;
                rows.into_iter()
                    .map(|row| row.try_get::<String>("migration"))
                    .collect()
            })
            .await
            .expect("query migrations table");
        for expected in [
            "2026_12_01_000001_create_pull_request_review_guides_table",
            "2026_12_01_000002_create_test_logins_table",
            "2026_12_01_000003_create_annotations_table",
            "2026_12_01_000004_create_secret_requests_table",
            "2026_12_01_000005_create_scheduled_tasks_tables",
            "2026_12_01_000006_create_auth_tables",
        ] {
            assert!(
                ran.iter().any(|name| name == expected),
                "migrations table must record {expected}: {ran:?}"
            );
        }
        rebooted.shutdown().await;
    }

    #[tokio::test]
    async fn trust_hosts_stripped_and_conn_routes_take_precedence() {
        let dir = TempDir::new("router");
        let app = AppHandle::boot_with_options(
            &dir.0,
            None,
            Some(Box::new(|routing| {
                routing.api(|route| {
                    route.get("/laravel-probe", || async { "laravel-ok" });
                });
            })),
        )
        .await
        .expect("boot with probe route");

        let deps = crate::methods::Deps {
            laravel_app: Some(app.clone()),
            ..crate::methods::Deps::default()
        };
        let auth = crate::auth::AuthStore::open(dir.0.join("auth.json")).expect("auth");
        let (_, descriptor) = tokio::sync::watch::channel(serde_json::json!({}));
        let state = crate::AppState {
            table: std::sync::Arc::new(crate::method_table(&deps)),
            auth,
            descriptor,
            engine: None,
            deps,
        };
        let router = crate::router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        // Requests with non-localhost Host headers (Tailscale IP / Orbit proxy / ephemeral port)
        // must not be rejected with 400 by TrustHosts.
        for host in [
            "127.0.0.1:43129",
            "100.64.12.34:3773",
            "my-box.tail1234.ts.net",
        ] {
            let response = http_get(addr, "/api/laravel-probe", host).await;
            assert!(
                response.starts_with("HTTP/1.1 200 OK\r\n"),
                "Laravel route must succeed for Host={host}, got: {response}"
            );
            assert!(
                response.ends_with("laravel-ok"),
                "Laravel route body mismatch for Host={host}, got: {response}"
            );
        }

        // Existing conn-server routes keep precedence.
        let health = http_get(addr, "/health", "100.64.12.34:3773").await;
        assert!(
            health.starts_with("HTTP/1.1 200 OK\r\n"),
            "existing conn-server /health route must continue to answer 200, got: {health}"
        );
        assert!(
            health.contains("\"server\":\"conn-server\""),
            "existing /health payload must be returned, got: {health}"
        );

        server.abort();
        app.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sqlite_file_and_wal_sidecars_have_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new("sqlite-perms");
        let db_path = dir.0.join(APP_DB_FILE);

        // Pre-create app.sqlite with overly permissive 0644 mode to verify boot repairs it.
        fs::write(&db_path, b"").expect("pre-create db");
        fs::set_permissions(&db_path, fs::Permissions::from_mode(0o644)).expect("set 0644");

        let app = AppHandle::boot_with_options(&dir.0, None, None)
            .await
            .expect("boot app");

        // Trigger a live WAL write so -wal and -shm sidecars are guaranteed to exist.
        app.scope(async || {
            let _ = laravel::db::query!("SELECT 1")
                .select()
                .await
                .expect("ping sqlite");
        })
        .await;

        for suffix in ["", "-wal", "-shm"] {
            let mut raw = db_path.as_os_str().to_os_string();
            raw.push(suffix);
            let path = PathBuf::from(raw);
            assert!(
                path.exists(),
                "expected SQLite file {} to exist while pool is open",
                path.display()
            );
            let mode = fs::metadata(&path)
                .expect("stat sqlite file")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(
                mode,
                0o600,
                "SQLite file {} must be 0600, got {:o}",
                path.display(),
                mode
            );
        }

        app.shutdown().await;
    }
}
