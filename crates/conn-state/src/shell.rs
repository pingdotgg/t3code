use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use crate::thread::parse_iso8601_epoch_ms;
use crate::timeline::format_subagent_display_title;

use conn_contract::{
    OrchestrationProjectShell as ProjectShell, OrchestrationV2AppThreadLineage as Lineage,
    OrchestrationV2AppThreadLineageRelationshipToParent as Relationship,
    OrchestrationV2AppThreadSettledOverride as SettledOverride,
    OrchestrationV2CreationSource as CreationSource,
    OrchestrationV2OlderSettledThreads as OlderSettledSnapshot,
    OrchestrationV2OlderSettledThreadsPage as OlderSettledPage,
    OrchestrationV2PendingRuntimeRequestSummaryKind as PendingRequestKind,
    OrchestrationV2ShellStreamItem as ShellStreamItem,
    OrchestrationV2ShellStreamItemThreadRemovedLocation as ThreadLocation,
    OrchestrationV2ShellThreadStatus as ShellThreadStatus,
    OrchestrationV2ThreadShell as ThreadShell,
};

/// What changed after applying one stream item, so the UI can repaint only what it must.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ShellChange {
    pub projects_changed: bool,
    /// Thread ids added, updated, or removed.
    pub threads_changed: Vec<String>,
    /// The server asked for a fresh snapshot (`snapshot-required`); resubscribe without
    /// `afterSequence`.
    pub snapshot_required: bool,
}

/// Coarse run state of a thread for the sidebar dot/spinner.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ThreadActivity {
    Idle,
    Working,
    NeedsAttention,
    Failed,
}

/// Rows per page of older settled threads (`OLDER_SETTLED_PAGE_SIZE`).
pub const OLDER_SETTLED_PAGE_SIZE: usize = 25;

/// A place in the settled order, settle time descending and thread id ascending
/// (`OrchestrationV2OlderSettledCursor`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SettledCursor {
    pub settled_at: String,
    pub thread_id: Option<String>,
}

/// Where the last snapshot cut the Settled shelf (`omitOlderSettled`): older settled threads are
/// left out of the shell and counted per project (`OlderSettled`).
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct OlderSettledCut {
    pub before: String,
    pub before_ms: i64,
    pub counts: HashMap<String, i64>,
    filings: Vec<conn_contract::OrbitProjectRef>,
}

#[must_use]
pub fn orbit_filing_key(id: i64) -> String {
    format!("orbit-project:{id}")
}

#[must_use]
pub fn orbit_filing_id(key: &str) -> Option<i64> {
    key.strip_prefix("orbit-project:")?.parse().ok()
}

#[must_use]
pub fn sidebar_project_key(thread: &ThreadShell) -> std::borrow::Cow<'_, str> {
    match thread.orbit_project.as_ref().and_then(Option::as_ref) {
        Some(project) => orbit_filing_key(project.id).into(),
        None => thread.project_id.as_str().into(),
    }
}

/// How reading the next page of older settled threads went.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PageStatus {
    #[default]
    Ready,
    Pending,
    Failed,
}

/// The older settled pages read below the cut (`OlderSettledPages`). Everything at or above the
/// frontier is local; a `None` frontier means no more can load.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct OlderSettled {
    cut: Option<OlderSettledCut>,
    threads: Vec<ThreadShell>,
    frontier: Option<SettledCursor>,
    #[serde(skip)]
    status: PageStatus,
    /// The projects the pages cover (`None`: all); a new scope starts over.
    scope: Option<Vec<String>>,
    /// Counts the snapshots seen, so an answer to an older read is dropped.
    #[serde(skip)]
    generation: u64,
}

/// What a merged shell keeps of another environment's Settled paging: that environment's own
/// cut, frontier and status, and the older pages read from it (`olderOf(environmentId)`).
#[derive(Clone, Debug, Default)]
struct ForeignOlder {
    environment_id: String,
    cut: Option<OlderSettledCut>,
    frontier: Option<SettledCursor>,
    status: PageStatus,
    /// Older settled threads read from that environment.
    loaded: Vec<ThreadShell>,
    /// Threads it holds that are older than its cut, by project.
    held_by_project: HashMap<String, usize>,
}

/// What a subagent, side chat or delegated task asks of the user, shown on its parent's row
/// (`PendingSubagentRequest`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PendingSubagentRequest {
    Approval,
    UserInput,
}

/// A child thread that waits on an approval, as its parent lists it (`ChildThreadApproval`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChildApprovalThread {
    pub id: String,
    /// The pending request advertised by the shell.
    pub request_id: String,
    /// The child's display title (`formatSubagentDisplayTitle` for a subagent).
    pub title: String,
}

/// A request on its way up the chain; a user-only card keeps its mark (`RolledUpRequest`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rolled {
    Approval,
    UserInput,
    UserOnlyInput,
}

/// `isListedThreadLineage`: subagents and side chats live inside their parent's view, never in
/// thread lists. Forks are listed.
#[must_use]
pub fn is_listed_lineage(lineage: &Lineage) -> bool {
    lineage.relationship_to_parent != Some(Relationship::Subagent)
        && lineage.side_chat != Some(true)
}

/// `isOlderSettledThreadShell`: a listed thread settled before the cut.
#[must_use]
pub fn is_older_settled(thread: &ThreadShell, before_ms: i64) -> bool {
    is_listed_lineage(&thread.lineage)
        && thread.settled_override == Some(SettledOverride::Settled)
        && thread
            .settled_at
            .as_deref()
            .and_then(parse_iso8601_epoch_ms)
            .is_some_and(|at| at < before_ms)
}

/// Whether a thread's run is live, so a question it asks still waits on the user
/// (`isChildRunLive`).
fn child_run_live(thread: &ThreadShell) -> bool {
    match &thread.activity_run_status {
        Some(status) => status.is_some(),
        None => matches!(
            thread.status,
            ShellThreadStatus::Preparing
                | ShellThreadStatus::Starting
                | ShellThreadStatus::Running
                | ShellThreadStatus::Waiting
        ),
    }
}

fn request_kind(thread: &ThreadShell) -> Option<PendingRequestKind> {
    thread
        .pending_runtime_request
        .as_ref()
        .map(|request| request.kind)
        .filter(|kind| *kind != PendingRequestKind::AuthRefresh)
}

fn as_rolled(kind: PendingRequestKind) -> Rolled {
    if kind == PendingRequestKind::UserInput {
        Rolled::UserInput
    } else {
        Rolled::Approval
    }
}

/// `hasPendingApprovals`: the thread waits on a request that is not a question or an auth refresh.
fn pending_approval_id(thread: &ThreadShell) -> Option<&str> {
    let request = thread.pending_runtime_request.as_ref()?;
    match request.kind {
        PendingRequestKind::UserInput | PendingRequestKind::AuthRefresh => None,
        _ => Some(&request.id),
    }
}

/// A subagent's own live request. Provider-native subagents ask on their parent, so they are
/// skipped (`subagentRequest`).
fn subagent_request(thread: &ThreadShell) -> Option<Rolled> {
    let kind = request_kind(thread)?;
    let is_subagent = thread.lineage.relationship_to_parent == Some(Relationship::Subagent);
    if (!is_subagent && thread.delegated_from.is_none())
        || (is_subagent && thread.creation_source == CreationSource::Provider)
        || !child_run_live(thread)
    {
        return None;
    }
    let rolled = as_rolled(kind);
    let user_only = thread
        .pending_runtime_request
        .as_ref()
        .is_some_and(|request| request.user_only == Some(true));
    Some(if rolled == Rolled::UserInput && user_only {
        Rolled::UserOnlyInput
    } else {
        rolled
    })
}

/// A side chat asks its user directly, so its questions roll up as well as its approvals.
fn side_chat_request(thread: &ThreadShell) -> Option<Rolled> {
    if thread.lineage.side_chat != Some(true) {
        return None;
    }
    request_kind(thread).map(as_rolled)
}

/// Flags `parent_id` with a child's `request`, and its parents while they are subagents or side
/// chats (`flag` in `pendingSubagentRequestsByThread`). Each hop stays on one environment.
fn flag_up<'a>(
    requests: &mut HashMap<String, Rolled>,
    by_id: &HashMap<&'a str, &'a ThreadShell>,
    same_environment: &impl Fn(&str, &str) -> bool,
    parent_id: Option<&'a str>,
    request: Rolled,
    child_id: &'a str,
) {
    // The coordinator answers a child's questions; approvals and user-only cards need the user.
    if request == Rolled::UserInput {
        return;
    }
    let mut seen: HashSet<&str> = HashSet::from([child_id]);
    let mut next = parent_id;
    while let Some(id) = next
        && seen.insert(id)
    {
        if requests.get(id) != Some(&Rolled::Approval) {
            requests.insert(id.to_owned(), request);
        }
        next = by_id.get(id).and_then(|parent| {
            (parent.lineage.relationship_to_parent == Some(Relationship::Subagent)
                || parent.lineage.side_chat == Some(true))
            .then_some(parent.lineage.parent_thread_id.as_deref())
            .flatten()
            .filter(|next| same_environment(id, next))
        });
    }
}

/// Whether two threads came from one environment. Unmerged shells know no environments and
/// match by id.
fn same_environment(a: Option<&str>, b: Option<&str>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

/// `pendingSubagentRequestsByThread`: the threads to flag for a subagent's live request, up its
/// subagent chain and through a side chat to its parent.
/// `environment_of` names the environment a listed thread came from, when the shell knows it;
/// `names` tells whether an id a task's `delegatedFrom` carries names that environment.
fn rolled_up_requests<'a>(
    threads: &'a [ThreadShell],
    environment_of: impl Fn(&str) -> Option<&'a str>,
    names: impl Fn(&str, &str) -> bool,
) -> HashMap<String, PendingSubagentRequest> {
    let mut requests: HashMap<String, Rolled> = HashMap::new();
    let by_id: HashMap<&str, &ThreadShell> = threads.iter().map(|t| (t.id.as_str(), t)).collect();
    // Another environment's thread with a child's parent id is not its parent. Unmerged shells
    // know no environments and match by id.
    let same_environment =
        |a: &str, b: &str| same_environment(environment_of(a), environment_of(b));
    for child in threads {
        let parent_id = child.lineage.parent_thread_id.as_deref();
        if parent_id.is_some_and(|parent| !same_environment(&child.id, parent)) {
            continue;
        }
        if child.lineage.side_chat == Some(true) {
            if let (Some(parent), Some(request)) = (parent_id, side_chat_request(child))
                && requests.get(parent) != Some(&Rolled::Approval)
            {
                requests.insert(parent.to_owned(), request);
            }
            continue;
        }
        if child.lineage.relationship_to_parent != Some(Relationship::Subagent) {
            continue;
        }
        if let Some(request) = subagent_request(child) {
            flag_up(
                &mut requests,
                &by_id,
                &same_environment,
                parent_id,
                request,
                child.id.as_str(),
            );
        }
    }
    // A task delegated from another environment's thread asks on that thread, with what its own
    // children ask (`delegatedSubagentRequestsAtom`). Each pass settles one more hop of a chain.
    // Another environment's copy of the same thread id is not the thread that delegated it.
    let tasks: Vec<(&ThreadShell, &str)> = threads
        .iter()
        .filter(|t| is_listed_lineage(&t.lineage))
        .filter_map(|t| {
            let from = t.delegated_from.as_ref()?;
            let parent = from.thread_id.as_str();
            environment_of(parent)
                .is_none_or(|env| names(env, &from.environment_id))
                .then_some((t, parent))
        })
        .collect();
    for _ in 0..tasks.len() {
        let before = requests.clone();
        for &(task, parent_id) in &tasks {
            let own = subagent_request(task);
            let request = match own {
                Some(Rolled::Approval) => own,
                _ => requests.get(task.id.as_str()).copied().or(own),
            };
            if let Some(request) = request {
                flag_up(
                    &mut requests,
                    &by_id,
                    &same_environment,
                    Some(parent_id),
                    request,
                    task.id.as_str(),
                );
            }
        }
        if requests == before {
            break;
        }
    }
    requests
        .into_iter()
        .map(|(id, request)| {
            let shown = match request {
                Rolled::Approval => PendingSubagentRequest::Approval,
                Rolled::UserInput | Rolled::UserOnlyInput => PendingSubagentRequest::UserInput,
            };
            (id, shown)
        })
        .collect()
}

/// Where a merge lists a thread of another environment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Place {
    Active,
    Archived,
    /// One of the older settled pages that environment read.
    Loaded,
}

/// What one environment added to a merged shell: the ids of its projects and of its active or
/// archived threads that no earlier environment listed.
#[derive(Debug, Default)]
pub(crate) struct Added<'a> {
    pub(crate) projects: Vec<&'a str>,
    pub(crate) threads: Vec<&'a str>,
}

/// The Settled paging a merge keeps of `other`, before its threads are counted.
fn foreign_paging(environment_id: &str, other: &ShellState) -> ForeignOlder {
    ForeignOlder {
        environment_id: environment_id.to_owned(),
        cut: other.older.cut.clone(),
        frontier: other.older.frontier.clone(),
        status: other.older.status,
        ..ForeignOlder::default()
    }
}

/// A thread whose change can move another thread's row or request.
pub(crate) fn moves_others(thread: &ThreadShell) -> bool {
    !is_listed_lineage(&thread.lineage)
        || thread.delegated_from.is_some()
        || thread.pending_runtime_request.is_some()
}

/// A read of the next page of older settled threads (`orchestration.getOlderSettledThreads`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OlderPageRequest {
    generation: u64,
    pub before: SettledCursor,
    /// `None`: every project.
    pub project_ids: Option<Vec<String>>,
}

impl OlderPageRequest {
    #[must_use]
    pub fn payload(&self) -> serde_json::Value {
        let mut value = serde_json::json!({
            "before": {"settledAt": self.before.settled_at},
            "limit": OLDER_SETTLED_PAGE_SIZE,
        });
        if let Some(id) = &self.before.thread_id {
            value["before"]["threadId"] = serde_json::json!(id);
        }
        if let Some(keys) = &self.project_ids {
            value["orbitProjectIds"] = serde_json::json!(
                keys.iter()
                    .filter_map(|key| orbit_filing_id(key))
                    .collect::<Vec<_>>()
            );
            value["projectIds"] = serde_json::json!(
                keys.iter()
                    .filter(|key| orbit_filing_id(key).is_none())
                    .collect::<Vec<_>>()
            );
        }
        value
    }
}

/// What the Settled shelf can tell about the older threads left out of the shell.
#[derive(Clone, Copy, Debug)]
pub struct OlderSettledView<'a> {
    /// The cut of the last snapshot; none when the shell keeps every settled thread.
    pub cut: Option<&'a OlderSettledCut>,
    /// Where listing stops until the next page is read; none when no more can load.
    pub frontier: Option<&'a SettledCursor>,
    pub status: PageStatus,
    /// Older threads read so far.
    pub loaded: usize,
}

/// Projects and threads from `orchestration.subscribeShell`.
#[derive(Clone, Debug, Default)]
pub struct ShellState {
    pub projects: Vec<ProjectShell>,
    pub threads: Vec<ThreadShell>,
    pub archived_threads: Vec<ThreadShell>,
    /// Last applied sequence; pass as `afterSequence` when resubscribing.
    pub sequence: Option<i64>,
    /// True once the server sent `synchronized`.
    pub synchronized: bool,
    /// Where the snapshot cut the Settled shelf, and the older settled threads read since.
    pub(crate) older: OlderSettled,
    requests: HashMap<String, PendingSubagentRequest>,
    /// The environment this shell's own threads came from, once a merge names it.
    environment_id: Option<String>,
    /// Other ids a merged environment goes by, to the id the merge names it by. A task's
    /// `delegatedFrom` carries its server's configured id, while a merge may name that
    /// environment by an Orbit target id or a URL.
    environment_aliases: HashMap<String, String>,
    /// Named by its own server's id ([`Self::name_environment`]), the id a `delegatedFrom`
    /// carries: any other id is another environment, never a possible alias of this one.
    named_by_server: bool,
    /// The Settled paging of the other environments merged in (`extend_with_environment`).
    foreign: Vec<ForeignOlder>,
    /// Which of `foreign` a merged-in thread belongs to, by thread id.
    foreign_of: HashMap<String, usize>,
    /// Projects of merged-in environments, keyed by `(environment_id, project_id)` so two
    /// environments with the same project id (e.g. `/srv/workspace`) never collide.
    foreign_projects: HashMap<(String, String), ProjectShell>,
    /// Merged environments whose threads are not the user's list: a machine connected only for
    /// work or a look (an Orbit Instance the user did not link). Their delegated children still
    /// merge, for their parents' Subagents and approvals; their own threads are never rows.
    unlisted_environments: std::collections::HashSet<String>,
}

impl ShellState {
    /// A shell holding `threads`, as a snapshot at `sequence` would leave it, for fixtures.
    #[must_use]
    pub fn from_parts(
        projects: Vec<ProjectShell>,
        threads: Vec<ThreadShell>,
        archived_threads: Vec<ThreadShell>,
        sequence: Option<i64>,
    ) -> Self {
        let mut state = Self {
            projects,
            threads,
            archived_threads,
            sequence,
            synchronized: true,
            ..Self::default()
        };
        state.refresh_derived();
        state
    }

    /// Applies one `subscribeShell` stream item.
    pub fn apply(&mut self, item: ShellStreamItem) -> ShellChange {
        match item {
            ShellStreamItem::Snapshot(snapshot_item) => {
                let snapshot = snapshot_item.snapshot;
                // An enrichment-only snapshot (`resolvedRepositoryIdentityRoots` present) carries
                // updated project repository identities with empty `threads` / `archivedThreads`.
                // Matching Conn's `mergeShellSnapshotProjects`, never overwrite threads or
                // sequence when we already hold an authoritative snapshot.
                if let Some(resolved_roots) = snapshot_item.resolved_repository_identity_roots
                    && self.sequence.is_some()
                {
                    let mut projects_changed = false;
                    for project in &mut self.projects {
                        let Some(candidate) = snapshot.projects.iter().find(|p| {
                            p.id == project.id && p.workspace_root == project.workspace_root
                        }) else {
                            continue;
                        };
                        let resolved = resolved_roots
                            .iter()
                            .any(|root| root == &project.workspace_root);
                        if resolved {
                            if project.repository_identity != candidate.repository_identity {
                                project.repository_identity = candidate.repository_identity.clone();
                                projects_changed = true;
                            }
                        } else if !has_repository_identity(project)
                            && has_repository_identity(candidate)
                        {
                            project.repository_identity = candidate.repository_identity.clone();
                            projects_changed = true;
                        }
                    }
                    return ShellChange {
                        projects_changed,
                        threads_changed: Vec::new(),
                        snapshot_required: false,
                    };
                }

                let prior_projects = std::mem::take(&mut self.projects);
                self.projects = snapshot
                    .projects
                    .into_iter()
                    .map(|mut project| {
                        if !has_repository_identity(&project)
                            && let Some(prior) = prior_projects.iter().find(|p| {
                                p.id == project.id && p.workspace_root == project.workspace_root
                            })
                            && has_repository_identity(prior)
                        {
                            project.repository_identity = prior.repository_identity.clone();
                        }
                        project
                    })
                    .collect();
                self.threads = snapshot.threads;
                self.archived_threads = snapshot.archived_threads;
                self.sequence = Some(snapshot.snapshot_sequence);
                sort_threads(&mut self.threads);
                sort_threads(&mut self.archived_threads);
                self.reset_older(snapshot.older_settled.as_ref());
                self.refresh_derived();

                let mut threads_changed =
                    Vec::with_capacity(self.threads.len() + self.archived_threads.len());
                threads_changed.extend(self.threads.iter().map(|t| t.id.clone()));
                threads_changed.extend(self.archived_threads.iter().map(|t| t.id.clone()));

                ShellChange {
                    projects_changed: true,
                    threads_changed,
                    snapshot_required: false,
                }
            }
            ShellStreamItem::ProjectUpdated(updated) => {
                self.advance_sequence(updated.sequence);
                upsert_project(&mut self.projects, updated.project);
                ShellChange {
                    projects_changed: true,
                    ..ShellChange::default()
                }
            }
            ShellStreamItem::ProjectRemoved(removed) => {
                self.advance_sequence(removed.sequence);
                let before = self.projects.len();
                self.projects.retain(|p| p.id != removed.project_id);
                ShellChange {
                    projects_changed: self.projects.len() != before,
                    ..ShellChange::default()
                }
            }
            ShellStreamItem::ThreadUpdated(updated) => {
                self.advance_sequence(updated.sequence);
                let thread_id = updated.thread.id.clone();
                let moves = moves_others(&updated.thread)
                    || self.find_thread(&thread_id).is_some_and(moves_others);
                // The live copy takes over from a page read earlier.
                self.older.threads.retain(|t| t.id != thread_id);
                match updated.location {
                    ThreadLocation::Active => {
                        self.archived_threads.retain(|t| t.id != thread_id);
                        upsert_thread(&mut self.threads, updated.thread);
                        sort_threads(&mut self.threads);
                    }
                    ThreadLocation::Archive => {
                        self.threads.retain(|t| t.id != thread_id);
                        upsert_thread(&mut self.archived_threads, updated.thread);
                        sort_threads(&mut self.archived_threads);
                    }
                }
                if moves {
                    self.refresh_derived();
                }
                ShellChange {
                    threads_changed: vec![thread_id],
                    ..ShellChange::default()
                }
            }
            ShellStreamItem::ThreadRemoved(removed) => {
                self.advance_sequence(removed.sequence);
                let moves = self
                    .find_thread(&removed.thread_id)
                    .is_some_and(moves_others);
                let was_older = self.older.threads.iter().any(|t| t.id == removed.thread_id);
                self.older.threads.retain(|t| t.id != removed.thread_id);
                let target = match removed.location {
                    ThreadLocation::Active => &mut self.threads,
                    ThreadLocation::Archive => &mut self.archived_threads,
                };
                let before = target.len();
                target.retain(|t| t.id != removed.thread_id);
                let threads_changed = if target.len() != before || was_older {
                    vec![removed.thread_id]
                } else {
                    Vec::new()
                };
                if moves {
                    self.refresh_derived();
                }
                ShellChange {
                    threads_changed,
                    ..ShellChange::default()
                }
            }
            ShellStreamItem::Synchronized(_) => {
                self.synchronized = true;
                ShellChange::default()
            }
            ShellStreamItem::SnapshotRequired(_) => {
                self.synchronized = false;
                ShellChange {
                    snapshot_required: true,
                    ..ShellChange::default()
                }
            }
        }
    }

    /// Adds another environment's projects and threads to this shell, as Conn lists every
    /// connected environment in one sidebar. An id this shell already holds keeps its first
    /// copy, so the primary environment always wins a collision. Threads sort again by activity.
    /// The older-settled paging state stays this environment's own.
    pub fn extend_with_environment(&mut self, environment_id: &str, other: &ShellState) {
        self.extend_with_environments(std::iter::once((environment_id, other)));
    }

    /// [`Self::extend_with_environment`] for several environments, in order, with one sort and
    /// one refresh of derived state for all of them. Returns, per environment, the ids of the
    /// projects and of the active or archived threads it added.
    pub(crate) fn extend_with_environments<'a>(
        &mut self,
        others: impl IntoIterator<Item = (&'a str, &'a ShellState)>,
    ) -> Vec<Added<'a>> {
        let (environment_ids, others): (Vec<&'a str>, Vec<&'a ShellState>) =
            others.into_iter().unzip();
        // Decide with borrowed ids first, then clone each added row once.
        let mut added: Vec<Added<'a>> = Vec::with_capacity(others.len());
        let mut rows: Vec<(usize, Place, &'a ThreadShell)> = Vec::new();
        let mut projects: Vec<&'a ProjectShell> = Vec::new();
        {
            let mut project_ids: HashSet<&str> =
                self.projects.iter().map(|p| p.id.as_str()).collect();
            let mut seen: HashSet<&str> = self
                .threads
                .iter()
                .chain(&self.archived_threads)
                .map(|t| t.id.as_str())
                .collect();
            for (index, other) in others.iter().enumerate() {
                let mut ids = Added::default();
                for project in &other.projects {
                    if project_ids.insert(project.id.as_str()) {
                        projects.push(project);
                        ids.projects.push(project.id.as_str());
                    }
                }
                for (place, list) in [
                    (Place::Active, &other.threads),
                    (Place::Archived, &other.archived_threads),
                ] {
                    for thread in list {
                        if seen.insert(thread.id.as_str()) {
                            rows.push((index, place, thread));
                            ids.threads.push(thread.id.as_str());
                        }
                    }
                }
                // Older pages skip what any environment lists, and repeats within this one.
                let mut loaded: HashSet<&str> = HashSet::new();
                for thread in &other.older.threads {
                    if !seen.contains(thread.id.as_str()) && loaded.insert(thread.id.as_str()) {
                        rows.push((index, Place::Loaded, thread));
                    }
                }
                added.push(ids);
            }
        }
        self.projects.extend(projects.into_iter().cloned());
        for (env_id, other) in environment_ids.iter().zip(&others) {
            for project in &other.projects {
                self.foreign_projects
                    .insert(((*env_id).to_owned(), project.id.clone()), project.clone());
            }
        }
        let base = self.foreign.len();
        self.foreign.extend(
            environment_ids
                .iter()
                .zip(&others)
                .map(|(id, other)| foreign_paging(id, other)),
        );
        for (index, place, thread) in rows {
            self.place_foreign(base + index, place, thread.clone());
        }
        for (index, other) in others.iter().enumerate() {
            self.recount_foreign_held(base + index, other);
        }
        sort_threads(&mut self.threads);
        sort_threads(&mut self.archived_threads);
        self.refresh_derived();
        added
    }

    /// Puts a thread of the environment merged in at `index` where `place` says.
    fn place_foreign(&mut self, index: usize, place: Place, thread: ThreadShell) {
        self.foreign_of.insert(thread.id.clone(), index);
        match place {
            Place::Active => self.threads.push(thread),
            Place::Archived => self.archived_threads.push(thread),
            Place::Loaded => self.foreign[index].loaded.push(thread),
        }
    }

    /// Counts again the threads `other` (merged in at `index`) holds below its own cut.
    pub(crate) fn recount_foreign_held(&mut self, index: usize, other: &ShellState) {
        let Some(foreign) = self.foreign.get_mut(index) else {
            return;
        };
        foreign.held_by_project.clear();
        let Some(cut) = &foreign.cut else {
            return;
        };
        for thread in other
            .threads
            .iter()
            .chain(&other.archived_threads)
            .chain(&other.older.threads)
        {
            if is_older_settled(thread, cut.before_ms) {
                *foreign
                    .held_by_project
                    .entry(sidebar_project_key(thread).into_owned())
                    .or_default() += 1;
            }
        }
    }

    /// How many environments are merged in.
    pub(crate) fn foreign_count(&self) -> usize {
        self.foreign.len()
    }

    /// Whether the Settled paging kept for the environment merged in at `index` is still what
    /// `other` holds: its cut, frontier and status.
    pub(crate) fn foreign_paging_matches(&self, index: usize, other: &ShellState) -> bool {
        self.foreign.get(index).is_some_and(|foreign| {
            foreign.cut == other.older.cut
                && foreign.frontier == other.older.frontier
                && foreign.status == other.older.status
        })
    }

    /// The environment merged in that `thread_id` belongs to, by index.
    pub(crate) fn foreign_index(&self, thread_id: &str) -> Option<usize> {
        self.foreign_of.get(thread_id).copied()
    }

    /// Whether the older pages kept for the environment merged in at `index` hold `thread_id`.
    pub(crate) fn foreign_loaded_holds(&self, index: usize, thread_id: &str) -> bool {
        self.foreign
            .get(index)
            .is_some_and(|foreign| foreign.loaded.iter().any(|t| t.id == thread_id))
    }

    /// Whether the older pages this shell read itself hold `thread_id`.
    pub(crate) fn own_older_holds(&self, thread_id: &str) -> bool {
        self.older.threads.iter().any(|t| t.id == thread_id)
    }

    /// Whether the active or archived list holds `thread_id`.
    pub(crate) fn lists(&self, thread_id: &str) -> bool {
        self.threads
            .iter()
            .chain(&self.archived_threads)
            .any(|t| t.id == thread_id)
    }

    /// Where this shell holds `thread_id`, in the order a merge looks: active, archived, then the
    /// older pages it read.
    pub(crate) fn locate(&self, thread_id: &str) -> Option<(Place, &ThreadShell)> {
        let find = |list: &'_ [ThreadShell]| list.iter().position(|t| t.id == thread_id);
        if let Some(at) = find(&self.threads) {
            return Some((Place::Active, &self.threads[at]));
        }
        if let Some(at) = find(&self.archived_threads) {
            return Some((Place::Archived, &self.archived_threads[at]));
        }
        find(&self.older.threads).map(|at| (Place::Loaded, &self.older.threads[at]))
    }

    /// Takes the copy of `thread_id` that the environment merged in at `index` put here, wherever
    /// it is listed.
    pub(crate) fn take_foreign(&mut self, index: usize, thread_id: &str) -> Option<ThreadShell> {
        if self.foreign_of.get(thread_id) != Some(&index) {
            return None;
        }
        self.foreign_of.remove(thread_id);
        let take = |list: &mut Vec<ThreadShell>| {
            list.iter()
                .position(|t| t.id == thread_id)
                .map(|at| list.remove(at))
        };
        take(&mut self.threads)
            .or_else(|| take(&mut self.archived_threads))
            .or_else(|| take(&mut self.foreign[index].loaded))
    }

    /// Lists `thread` again for the environment merged in at `index`.
    pub(crate) fn put_foreign(&mut self, index: usize, place: Place, thread: ThreadShell) {
        self.place_foreign(index, place, thread);
    }

    /// Restores the order and the derived state after [`Self::take_foreign`] and
    /// [`Self::put_foreign`].
    pub(crate) fn finish_foreign_update(&mut self, refresh: bool) {
        sort_threads(&mut self.threads);
        sort_threads(&mut self.archived_threads);
        if refresh {
            self.refresh_derived();
        }
    }

    /// Forgets the projects and Settled paging of merged environments before merging again.
    pub(crate) fn clear_foreign(&mut self) {
        self.foreign.clear();
        self.foreign_of.clear();
        self.foreign_projects.clear();
    }

    /// Active threads of `project_id`, newest activity first.
    pub fn threads_for_project<'a>(
        &'a self,
        project_id: &'a str,
    ) -> impl Iterator<Item = &'a ThreadShell> + 'a {
        self.threads
            .iter()
            .filter(move |t| t.project_id == project_id)
    }

    /// Finds an active thread by id.
    #[must_use]
    pub fn thread(&self, thread_id: &str) -> Option<&ThreadShell> {
        self.threads.iter().find(|t| t.id == thread_id)
    }

    /// Finds any thread by id across both active and archived thread lists.
    #[must_use]
    pub fn find_thread(&self, thread_id: &str) -> Option<&ThreadShell> {
        self.every_thread().find(|t| t.id == thread_id)
    }

    /// Every thread [`Self::find_thread`] can find: active, archived, and the older settled pages
    /// read here or by the environments merged in.
    pub fn every_thread(&self) -> impl Iterator<Item = &ThreadShell> {
        self.threads
            .iter()
            .chain(self.archived_threads.iter())
            .chain(self.older.threads.iter())
            .chain(self.foreign.iter().flat_map(|f| f.loaded.iter()))
    }

    /// Returns `true` when `thread` is a delegated subagent child rather than a top-level thread.
    #[must_use]
    pub fn is_subagent(thread: &ThreadShell) -> bool {
        thread.lineage.parent_thread_id.is_some()
    }

    /// The thread whose sidebar row stands for `thread_id` (`resolveListedAncestorThreadRef`):
    /// itself when the sidebar lists it, else its nearest ancestor it lists, so a subagent, a side
    /// chat or a delegated task that is open keeps its parent's row current. A chain that breaks
    /// (a parent the shell does not know, or a loop) stands for the thread itself.
    #[must_use]
    pub fn listed_ancestor<'a>(&'a self, thread_id: &str) -> Option<&'a str> {
        let (start, start_env) = self.find_thread_with_environment(thread_id)?;
        let (mut thread, mut thread_env) = (start, start_env);
        let mut visited: HashSet<&str> = HashSet::new();
        // The bound only ends a chain that loops without revisiting.
        for _ in 0..64 {
            let parent_id = if is_listed_lineage(&thread.lineage) {
                match thread.delegated_from.as_ref() {
                    Some(from) => from.thread_id.as_str(),
                    None => return Some(thread.id.as_str()),
                }
            } else {
                match thread.lineage.parent_thread_id.as_deref() {
                    Some(parent) => parent,
                    None => return Some(start.id.as_str()),
                }
            };
            if !visited.insert(thread.id.as_str()) {
                return Some(start.id.as_str());
            }
            let Some((parent, parent_env)) = self.find_thread_with_environment(parent_id) else {
                return Some(start.id.as_str());
            };
            // Another environment's copy of the parent id is not the parent.
            let parent_here = match thread.delegated_from.as_ref() {
                Some(from) if is_listed_lineage(&thread.lineage) => {
                    self.delegated_by(from, parent_env)
                }
                _ => same_environment(thread_env, parent_env),
            };
            if !parent_here {
                return Some(start.id.as_str());
            }
            (thread, thread_env) = (parent, parent_env);
        }
        Some(start.id.as_str())
    }

    /// Whether the sidebar lists a row for `thread`: not a subagent or side chat, and not a task
    /// shown under the thread that delegated it (`isShownUnderParent`).
    #[must_use]
    pub fn is_listed(&self, thread: &ThreadShell) -> bool {
        is_listed_lineage(&thread.lineage)
            && thread.delegated_from.is_none()
            && (self.unlisted_environments.is_empty()
                || self
                    .environment_of(&thread.id)
                    .is_none_or(|environment| !self.unlisted_environments.contains(environment)))
    }

    /// Sets the merged environments whose threads are not listed (see `unlisted_environments`).
    /// Returns whether it changed.
    pub fn set_unlisted_environments(
        &mut self,
        environments: std::collections::HashSet<String>,
    ) -> bool {
        if self.unlisted_environments == environments {
            return false;
        }
        self.unlisted_environments = environments;
        true
    }

    /// Whether `thread` lives under another thread rather than in the list: a subagent, a side
    /// chat, or a task shown under the thread that delegated it.
    #[must_use]
    pub fn is_child(thread: &ThreadShell) -> bool {
        !is_listed_lineage(&thread.lineage) || thread.delegated_from.is_some()
    }

    /// What `thread_id`'s subagents, side chats and delegated tasks ask of the user
    /// (`pendingSubagentRequest`).
    #[must_use]
    pub fn subagent_request(&self, thread_id: &str) -> Option<PendingSubagentRequest> {
        self.requests.get(thread_id).copied()
    }

    /// The descendants of `parent_id` that wait on an approval, in walk order
    /// (`childThreadInputsAtom` filtered by `hasPendingApprovals`, the input of
    /// `childThreadApprovalsAtom`). A descendant is a subagent, a side chat or a delegated task
    /// of the parent or of another descendant. The shell only says that one asks; what it asks
    /// comes from the child's own thread stream.
    #[must_use]
    pub fn child_approval_threads(&self, parent_id: &str) -> Vec<ChildApprovalThread> {
        // Runs on every event batch: skip the walk while no thread asks for an approval.
        if !self
            .threads
            .iter()
            .any(|thread| pending_approval_id(thread).is_some())
        {
            return Vec::new();
        }
        // `parent_id` is the row `find_thread` returns; its children belong to that row's
        // environment, which may not be the one `foreign_of` names for the id.
        let root_env = self
            .find_thread_with_environment(parent_id)
            .and_then(|(_, env)| env);
        let env_of_parent = |id: &str| {
            if id == parent_id {
                root_env
            } else {
                self.environment_of(id)
            }
        };
        let mut children: HashMap<&str, Vec<&ThreadShell>> = HashMap::new();
        for thread in &self.threads {
            let parent = thread.lineage.parent_thread_id.as_deref();
            if let Some(parent) = parent
                && (thread.lineage.relationship_to_parent == Some(Relationship::Subagent)
                    || thread.lineage.side_chat == Some(true))
            {
                if same_environment(self.environment_of(&thread.id), env_of_parent(parent)) {
                    children.entry(parent).or_default().push(thread);
                }
            } else if let Some(from) = thread.delegated_from.as_ref()
                && self.delegated_by(from, env_of_parent(&from.thread_id))
            {
                children
                    .entry(from.thread_id.as_str())
                    .or_default()
                    .push(thread);
            }
        }
        let mut seen: HashSet<&str> = HashSet::from([parent_id]);
        let mut walk = vec![parent_id];
        let mut found = Vec::new();
        let mut index = 0;
        while let Some(&parent) = walk.get(index) {
            index += 1;
            for child in children.get(parent).into_iter().flatten() {
                if !seen.insert(child.id.as_str()) {
                    continue;
                }
                walk.push(child.id.as_str());
                let asks = subagent_request(child).is_some() || side_chat_request(child).is_some();
                if asks && let Some(request_id) = pending_approval_id(child) {
                    found.push(ChildApprovalThread {
                        id: child.id.clone(),
                        request_id: request_id.to_owned(),
                        title: if child.lineage.relationship_to_parent
                            == Some(Relationship::Subagent)
                        {
                            format_subagent_display_title(&child.title)
                        } else {
                            child.title.clone()
                        },
                    });
                }
            }
        }
        found
    }

    /// Recomputes the requests rolled up to each parent.
    pub(crate) fn refresh_derived(&mut self) {
        let requests = rolled_up_requests(
            &self.threads,
            |id| self.environment_of(id),
            |env, named| self.names_environment(env, named),
        );
        self.requests = requests;
    }

    /// The environment `thread_id` came from, when a merge named it.
    fn environment_of(&self, thread_id: &str) -> Option<&str> {
        match self.foreign_of.get(thread_id) {
            Some(&index) => self.foreign.get(index).map(|f| f.environment_id.as_str()),
            None => self.environment_id.as_deref(),
        }
    }

    /// [`Self::find_thread`] with the environment of the row it found. An id listed in more than
    /// one environment's older pages has one `foreign_of` entry, so the row decides.
    #[must_use]
    pub fn find_thread_with_environment(
        &self,
        thread_id: &str,
    ) -> Option<(&ThreadShell, Option<&str>)> {
        let own = self.environment_id.as_deref();
        if let Some(thread) = self
            .threads
            .iter()
            .chain(&self.archived_threads)
            .find(|t| t.id == thread_id)
        {
            return Some((thread, self.environment_of(thread_id)));
        }
        if let Some(thread) = self.older.threads.iter().find(|t| t.id == thread_id) {
            return Some((thread, own));
        }
        self.foreign.iter().find_map(|foreign| {
            foreign
                .loaded
                .iter()
                .find(|t| t.id == thread_id)
                .map(|thread| (thread, Some(foreign.environment_id.as_str())))
        })
    }

    /// Whether a thread of environment `env` with `from`'s thread id delegated the task.
    pub(crate) fn delegated_by(
        &self,
        from: &conn_contract::OrchestrationV2LinkedSender,
        env: Option<&str>,
    ) -> bool {
        env.is_none_or(|env| self.names_environment(env, &from.environment_id))
    }

    /// Whether `named`, an id from a task's `delegatedFrom`, is merged environment `env`: its
    /// merge id or an alias of it. An id that names no merged environment (a cache saved before
    /// configured ids, its server offline) matches by thread id alone, as unmerged shells do.
    fn names_environment(&self, env: &str, named: &str) -> bool {
        env == named
            || self.environment_aliases.get(named).map_or(
                !self.named_by_server && !self.knows_environment(named),
                |id| id == env,
            )
    }

    /// Whether `named` is a merged environment's id or an alias of one.
    fn knows_environment(&self, named: &str) -> bool {
        self.environment_id.as_deref() == Some(named)
            || self.foreign.iter().any(|f| f.environment_id == named)
            || self.environment_aliases.contains_key(named)
    }

    /// Sets the other ids the merged environments go by (see `environment_aliases`).
    pub(crate) fn set_environment_aliases(&mut self, aliases: &HashMap<String, String>) {
        if &self.environment_aliases != aliases {
            self.environment_aliases.clone_from(aliases);
        }
    }

    /// Names the environment this unmerged shell came from, so a task delegated from another
    /// environment's thread with the same id does not flag the thread here.
    pub fn name_environment(&mut self, environment_id: &str) {
        if self.environment_id.as_deref() != Some(environment_id) || !self.named_by_server {
            self.set_environment_id(environment_id);
            self.named_by_server = true;
            self.refresh_derived();
        }
    }

    /// The server id [`Self::name_environment`] named this shell by, if any.
    #[must_use]
    pub fn server_environment_id(&self) -> Option<&str> {
        self.environment_id
            .as_deref()
            .filter(|_| self.named_by_server)
    }

    /// Names the environment this shell's own threads came from.
    pub(crate) fn set_environment_id(&mut self, environment_id: &str) {
        if self.environment_id.as_deref() != Some(environment_id) {
            self.environment_id = Some(environment_id.to_owned());
        }
    }

    /// Returns `true` when `thread` belongs in the Settled shelf (`settledAt` or `archivedAt` set).
    #[must_use]
    pub fn is_settled(thread: &ThreadShell) -> bool {
        thread
            .settled_at
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || thread
                .archived_at
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    }

    /// Whether `thread` runs, is queued, or waits on the user: the sidebar shows it working or
    /// needing attention (`resolveSidebarThreadStatus`). A thread that is not live changes only
    /// when something starts it again, which the shell reports.
    #[must_use]
    pub fn is_live(thread: &ThreadShell) -> bool {
        matches!(
            thread_activity(thread),
            ThreadActivity::Working | ThreadActivity::NeedsAttention
        )
    }

    /// Top-level active (unsettled, non-archived, non-deleted, listed) threads, newest first.
    pub fn top_level_active_threads(&self) -> impl Iterator<Item = &ThreadShell> {
        self.threads
            .iter()
            .filter(|t| t.deleted_at.is_none() && self.is_listed(t) && !Self::is_settled(t))
    }

    /// Top-level settled threads the client holds, whether the shelf lists them yet or not: the
    /// settled rows of `threads`, the archived ones and the older settled pages read so far,
    /// newest settle first (`sortSettledThreads`).
    #[must_use]
    pub fn all_settled_threads(&self) -> Vec<&ThreadShell> {
        let mut out: Vec<&ThreadShell> = self
            .threads
            .iter()
            .filter(|t| t.deleted_at.is_none() && self.is_listed(t) && Self::is_settled(t))
            .chain(
                self.archived_threads
                    .iter()
                    .filter(|t| t.deleted_at.is_none() && self.is_listed(t)),
            )
            .chain(
                self.older
                    .threads
                    .iter()
                    .chain(self.foreign.iter().flat_map(|f| f.loaded.iter()))
                    .filter(|t| t.deleted_at.is_none() && self.is_listed(t)),
            )
            .collect();
        // Each row's time is read once, not once per comparison: thousands of rows sort here on
        // every sidebar render.
        out.sort_by_cached_key(|thread| {
            let thread: &ThreadShell = thread;
            (
                std::cmp::Reverse(settled_sort_time(thread)),
                thread.id.as_str(),
            )
        });
        out
    }

    /// The settled threads the shelf may list: those at or above its frontier
    /// (`isListedSettledThread`).
    #[must_use]
    pub fn top_level_settled_threads(&self) -> Vec<&ThreadShell> {
        let mut out = self.all_settled_threads();
        out.retain(|t| self.is_listed_settled(t));
        out
    }

    /// `isListedSettledThread`: the shelf lists a row at or above its frontier, so a row that
    /// turns older mid-session waits for the range that holds it.
    #[must_use]
    pub fn is_listed_settled(&self, thread: &ThreadShell) -> bool {
        // A thread of another environment is listed against that environment's own frontier.
        let frontier = match self.foreign_of.get(&thread.id) {
            Some(&index) => &self.foreign[index].frontier,
            None => &self.older.frontier,
        };
        let Some(frontier) = frontier else {
            return true;
        };
        let Some(settled_at) = thread.settled_at.as_deref() else {
            return true;
        };
        let (at, cursor) = (
            parse_iso8601_epoch_ms(settled_at),
            parse_iso8601_epoch_ms(&frontier.settled_at),
        );
        match (at, cursor) {
            (Some(at), Some(cursor)) => {
                !(at < cursor
                    || (at == cursor
                        && frontier
                            .thread_id
                            .as_deref()
                            .is_some_and(|id| thread.id.as_str() > id)))
            }
            _ => true,
        }
    }

    /// Where the shelf stands on older settled threads, for its count and its "Show more".
    #[must_use]
    pub fn older_settled(&self) -> OlderSettledView<'_> {
        let statuses =
            || std::iter::once(self.older.status).chain(self.foreign.iter().map(|f| f.status));
        // Any environment reading a page, or failing to, is what the shelf's footer shows.
        let status = if statuses().any(|s| s == PageStatus::Pending) {
            PageStatus::Pending
        } else if statuses().any(|s| s == PageStatus::Failed) {
            PageStatus::Failed
        } else {
            PageStatus::Ready
        };
        OlderSettledView {
            cut: self.older.cut.as_ref(),
            frontier: self.older.frontier.as_ref(),
            status,
            loaded: self.older.threads.len()
                + self.foreign.iter().map(|f| f.loaded.len()).sum::<usize>(),
        }
    }

    /// Older settled threads of the projects in `scope` (`None`: all) that this client does not
    /// hold: the server's counts minus the older rows it has (`unloadedOlderSettledCount`).
    #[must_use]
    pub fn unloaded_older_settled(&self, scope: Option<&HashSet<String>>) -> usize {
        let in_scope = |project: &str| scope.is_none_or(|ids| ids.contains(project));
        let own = self.unloaded_own_older_settled(&in_scope);
        let others: usize = self
            .foreign
            .iter()
            .filter_map(|foreign| {
                let cut = foreign.cut.as_ref()?;
                let counted: i64 = cut
                    .counts
                    .iter()
                    .filter(|(project, _)| in_scope(project))
                    .map(|(_, count)| *count)
                    .sum();
                let held: usize = foreign
                    .held_by_project
                    .iter()
                    .filter(|(project, _)| in_scope(project))
                    .map(|(_, held)| *held)
                    .sum();
                Some(
                    usize::try_from(counted - i64::try_from(held).unwrap_or(i64::MAX)).unwrap_or(0),
                )
            })
            .sum();
        own + others
    }

    fn unloaded_own_older_settled(&self, in_scope: &dyn Fn(&str) -> bool) -> usize {
        let Some(cut) = &self.older.cut else {
            return 0;
        };
        let counted: i64 = cut
            .counts
            .iter()
            .filter(|(project, _)| in_scope(project))
            .map(|(_, count)| *count)
            .sum();
        let held = self
            .threads
            .iter()
            .chain(&self.archived_threads)
            .chain(&self.older.threads)
            // Runs on every sidebar render over thousands of threads: cheapest test first.
            .filter(|t| {
                is_older_settled(t, cut.before_ms)
                    && in_scope(&sidebar_project_key(t))
                    && !self.foreign_of.contains_key(&t.id)
            })
            .count();
        usize::try_from(counted - i64::try_from(held).unwrap_or(i64::MAX)).unwrap_or(0)
    }

    /// The projects the older pages are read for now (`None`: all), sorted.
    #[must_use]
    pub fn older_scope(&self) -> Option<&Vec<String>> {
        self.older.scope.as_ref()
    }

    /// The projects the older pages are read for (`None`: all). A new scope drops the pages read
    /// for the old one and starts again at the cut.
    pub fn set_older_scope(&mut self, scope: Option<Vec<String>>) {
        let scope = scope.map(|mut ids| {
            ids.sort();
            ids
        });
        if self.older.scope == scope {
            return;
        }
        self.older.scope = scope;
        self.older.threads.clear();
        self.older.frontier = self.older.cut.as_ref().map(|cut| SettledCursor {
            settled_at: cut.before.clone(),
            thread_id: None,
        });
        self.older.status = PageStatus::Ready;
        self.older.generation += 1;
    }

    /// The next page to read when the shelf lists fewer rows than it shows
    /// (`wantedOlderSettledPages`): the cursor below the rows read, once the one before it has
    /// answered. Mark it with [`Self::older_page_started`].
    #[must_use]
    pub fn next_older_page(&self, listed: usize, visible: usize) -> Option<OlderPageRequest> {
        if listed >= visible || self.older.status != PageStatus::Ready {
            return None;
        }
        Some(OlderPageRequest {
            generation: self.older.generation,
            before: self.older.frontier.clone()?,
            project_ids: self.older.scope.clone(),
        })
    }

    /// A read of `request` is on its way.
    pub fn older_page_started(&mut self, request: &OlderPageRequest) {
        if request.generation == self.older.generation {
            self.older.status = PageStatus::Pending;
        }
    }

    /// The page for `request` arrived. A short page ends the chain.
    pub fn apply_older_page(&mut self, request: &OlderPageRequest, page: OlderSettledPage) {
        if request.generation != self.older.generation {
            return;
        }
        let last = page.threads.last().and_then(|thread| {
            thread.settled_at.clone().map(|settled_at| SettledCursor {
                settled_at,
                thread_id: Some(thread.id.clone()),
            })
        });
        let full = page.threads.len() >= OLDER_SETTLED_PAGE_SIZE;
        for thread in page.threads {
            if self.threads.iter().any(|t| t.id == thread.id) {
                continue;
            }
            match self.older.threads.iter_mut().find(|t| t.id == thread.id) {
                Some(existing) => *existing = thread,
                None => self.older.threads.push(thread),
            }
        }
        self.older.frontier = if full { last } else { None };
        self.older.status = PageStatus::Ready;
    }

    /// The read for `request` failed; `Show more` offers a retry.
    pub fn older_page_failed(&mut self, request: &OlderPageRequest) {
        if request.generation == self.older.generation {
            self.older.status = PageStatus::Failed;
        }
    }

    /// `retry` on a failed page: the next read goes again.
    pub fn retry_older_page(&mut self) {
        if self.older.status == PageStatus::Failed {
            self.older.status = PageStatus::Ready;
        }
    }

    pub fn older_orbit_projects(&self) -> impl Iterator<Item = &conn_contract::OrbitProjectRef> {
        self.older
            .cut
            .iter()
            .chain(self.foreign.iter().filter_map(|f| f.cut.as_ref()))
            .flat_map(|cut| cut.filings.iter())
    }

    fn reset_older(&mut self, cut: Option<&OlderSettledSnapshot>) {
        self.older.cut = cut.map(|cut| {
            let mut counts: HashMap<String, i64> = cut
                .counts
                .iter()
                .map(|c| (c.project_id.clone(), c.count))
                .collect();
            let mut filings = Vec::new();
            for filed in cut.filed_counts.iter().flatten() {
                *counts.entry(filed.project_id.clone()).or_default() -= filed.count;
                *counts
                    .entry(orbit_filing_key(filed.orbit_project.id))
                    .or_default() += filed.count;
                filings.push(filed.orbit_project.clone());
            }
            OlderSettledCut {
                before: cut.before.clone(),
                before_ms: parse_iso8601_epoch_ms(&cut.before).unwrap_or(i64::MIN),
                counts,
                filings,
            }
        });
        self.older.threads.clear();
        self.older.frontier = self.older.cut.as_ref().map(|cut| SettledCursor {
            settled_at: cut.before.clone(),
            thread_id: None,
        });
        self.older.status = PageStatus::Ready;
        self.older.generation += 1;
    }

    /// Sidebar group labels keyed by environment and project, including colliding project ids.
    #[must_use]
    pub fn project_group_labels<'a>(
        &'a self,
        origins: Option<&'a crate::environments::Origins>,
    ) -> HashMap<(&'a str, &'a str), String> {
        let mut projects: Vec<_> = self
            .projects
            .iter()
            .map(|p| {
                let env = origins.map_or_else(
                    || self.environment_id.as_deref().unwrap_or(""),
                    |origins| origins.environment_of_project(&p.id),
                );
                (env, p)
            })
            .collect();
        let mut foreign: Vec<_> = self.foreign_projects.iter().collect();
        foreign.sort_unstable_by_key(|(key, _)| *key);
        projects.extend(foreign.into_iter().filter_map(|((env, id), project)| {
            let listed_env = origins.map(|origins| origins.environment_of_project(id));
            (listed_env != Some(env.as_str())).then_some((env.as_str(), project))
        }));
        crate::project_groups::scoped_project_group_labels(&projects)
    }

    /// Finds a project by id.
    #[must_use]
    pub fn project(&self, project_id: &str) -> Option<&ProjectShell> {
        self.projects.iter().find(|p| p.id == project_id)
    }

    /// Finds a project by `(environment_id, project_id)`, falling back to `self.project`
    /// when no environment-specific entry is recorded.
    #[must_use]
    pub fn project_in_environment(
        &self,
        environment_id: Option<&str>,
        project_id: &str,
    ) -> Option<&ProjectShell> {
        if let Some(env) = environment_id
            && let Some(project) = self
                .foreign_projects
                .get(&(env.to_owned(), project_id.to_owned()))
        {
            return Some(project);
        }
        self.project(project_id)
    }

    /// Finds the project for `thread_id`, scoped to the environment that owns `thread_id`.
    #[must_use]
    pub fn project_for_thread(&self, thread_id: &str, project_id: &str) -> Option<&ProjectShell> {
        let env = self
            .find_thread_with_environment(thread_id)
            .and_then(|(_, env)| env);
        self.project_in_environment(env, project_id)
    }

    /// Run state for the sidebar indicator.
    ///
    /// Mirrors Conn's `resolveSidebarThreadStatus` (`Sidebar.logic.ts`):
    /// pending approval/user-input/guest requests take precedence as `NeedsAttention`,
    /// followed by active run statuses (`Working`), then `Failed`, else `Idle`.
    #[must_use]
    pub fn activity(&self, thread_id: &str) -> ThreadActivity {
        let Some(thread) = self.find_thread(thread_id) else {
            return ThreadActivity::Idle;
        };
        // A subagent's or side chat's request needs the user whatever the parent itself is doing.
        if self.requests.contains_key(thread_id) {
            return ThreadActivity::NeedsAttention;
        }
        thread_activity(thread)
    }

    fn advance_sequence(&mut self, seq: i64) {
        self.sequence = Some(self.sequence.map_or(seq, |prev| prev.max(seq)));
    }
}

fn thread_activity(thread: &ThreadShell) -> ThreadActivity {
    if let Some(req) = &thread.pending_runtime_request
        && req.kind != PendingRequestKind::AuthRefresh
    {
        return ThreadActivity::NeedsAttention;
    }

    if thread.pending_guest_message_count.unwrap_or(0) > 0 {
        return ThreadActivity::NeedsAttention;
    }

    if matches!(thread.activity_run_status, Some(Some(_))) {
        return ThreadActivity::Working;
    }

    match thread.status {
        ShellThreadStatus::Preparing
        | ShellThreadStatus::Queued
        | ShellThreadStatus::Starting
        | ShellThreadStatus::Running
        | ShellThreadStatus::Waiting => ThreadActivity::Working,
        ShellThreadStatus::Failed => ThreadActivity::Failed,
        ShellThreadStatus::Idle
        | ShellThreadStatus::Completed
        | ShellThreadStatus::Interrupted
        | ShellThreadStatus::Cancelled
        | ShellThreadStatus::RolledBack => ThreadActivity::Idle,
    }
}

fn has_repository_identity(project: &ProjectShell) -> bool {
    matches!(project.repository_identity, Some(Some(_)))
}

fn upsert_project(projects: &mut Vec<ProjectShell>, mut project: ProjectShell) {
    if let Some(existing) = projects.iter_mut().find(|p| p.id == project.id) {
        if !has_repository_identity(&project)
            && existing.workspace_root == project.workspace_root
            && has_repository_identity(existing)
        {
            project.repository_identity = existing.repository_identity.clone();
        }
        *existing = project;
    } else {
        projects.push(project);
    }
}

fn upsert_thread(threads: &mut Vec<ThreadShell>, thread: ThreadShell) {
    if let Some(existing) = threads.iter_mut().find(|t| t.id == thread.id) {
        *existing = thread;
    } else {
        threads.push(thread);
    }
}

/// Sorts threads by most-recent activity (`updated_at`, then `created_at`) descending,
/// with deterministic `id` ascending tie-break.
fn sort_threads(threads: &mut [ThreadShell]) {
    threads.sort_by(compare_threads);
}

/// What `sortSettledThreads` orders by: settle time, else the thread's activity, newest first.
/// Ties go by id in plain order, as the server pages them.
pub(crate) fn settled_sort_time(thread: &ThreadShell) -> i64 {
    thread
        .settled_at
        .as_deref()
        .and_then(parse_iso8601_epoch_ms)
        .or_else(|| parse_iso8601_epoch_ms(activity_timestamp(thread)))
        .unwrap_or(0)
}

fn compare_threads(left: &ThreadShell, right: &ThreadShell) -> Ordering {
    let left_ts = activity_timestamp(left);
    let right_ts = activity_timestamp(right);
    right_ts
        .cmp(left_ts)
        .then_with(|| right.created_at.cmp(&left.created_at))
        .then_with(|| left.id.cmp(&right.id))
}

/// Conn orders the sidebar by the latest user message, then by update time.
fn activity_timestamp(thread: &ThreadShell) -> &str {
    if let Some(ts) = thread.latest_user_message_at.as_deref()
        && !ts.is_empty()
    {
        ts
    } else if !thread.updated_at.is_empty() {
        &thread.updated_at
    } else {
        &thread.created_at
    }
}

#[cfg(test)]
mod tests {
    use conn_contract::{OrchestrationV2ShellStreamItem, from_json};
    use serde_json::{Value, json};

    use super::*;
    use crate::test_threads::thread_json;

    fn snapshot(threads: Vec<Value>, older: Option<Value>) -> ShellState {
        let mut snapshot = json!({
            "schemaVersion": 1,
            "snapshotSequence": 7,
            "projects": [],
            "threads": threads,
            "archivedThreads": []
        });
        if let Some(older) = older {
            snapshot["olderSettled"] = older;
        }
        let item: OrchestrationV2ShellStreamItem =
            from_json(json!({"kind": "snapshot", "snapshot": snapshot})).expect("snapshot decodes");
        let mut state = ShellState::default();
        state.apply(item);
        state
    }

    fn child_of(parent: &str, edit: impl FnOnce(&mut Value)) -> impl FnOnce(&mut Value) {
        let parent = parent.to_owned();
        move |t| {
            t["lineage"]["parentThreadId"] = json!(parent);
            t["lineage"]["relationshipToParent"] = json!("subagent");
            t["status"] = json!("running");
            t["pendingRuntimeRequest"] =
                json!({"id": "r", "kind": "command", "createdAt": "2026-11-13T09:00:00.000Z"});
            edit(t);
        }
    }

    fn ids(threads: &[&ThreadShell]) -> Vec<String> {
        threads.iter().map(|t| t.id.clone()).collect()
    }

    #[test]
    fn a_subagents_approval_rolls_up_its_chain_and_its_questions_stay_with_it() {
        let state = snapshot(
            vec![
                thread_json("root", "p", |_| {}),
                thread_json("mid", "p", child_of("root", |_| {})),
                thread_json(
                    "leaf",
                    "p",
                    child_of("mid", |t| {
                        t["pendingRuntimeRequest"]["kind"] = json!("command");
                    }),
                ),
                thread_json(
                    "asker",
                    "p",
                    child_of("root", |t| {
                        t["pendingRuntimeRequest"]["kind"] = json!("user_input");
                    }),
                ),
            ],
            None,
        );
        assert_eq!(
            state.subagent_request("root"),
            Some(PendingSubagentRequest::Approval)
        );
        assert_eq!(
            state.subagent_request("mid"),
            Some(PendingSubagentRequest::Approval)
        );
        assert_eq!(state.subagent_request("leaf"), None);
        // A request one of its subagents makes needs the user whatever the parent itself is doing.
        assert_eq!(state.activity("root"), ThreadActivity::NeedsAttention);
        assert_eq!(state.activity("mid"), ThreadActivity::NeedsAttention);
    }

    #[test]
    fn a_question_alone_does_not_roll_up_but_a_side_chat_question_does() {
        let asker = snapshot(
            vec![
                thread_json("root", "p", |_| {}),
                thread_json(
                    "asker",
                    "p",
                    child_of("root", |t| {
                        t["pendingRuntimeRequest"]["kind"] = json!("user_input");
                    }),
                ),
            ],
            None,
        );
        assert_eq!(asker.subagent_request("root"), None);
        let chat = snapshot(
            vec![
                thread_json("root", "p", |_| {}),
                thread_json("chat", "p", |t| {
                    t["lineage"]["parentThreadId"] = json!("root");
                    t["lineage"]["relationshipToParent"] = json!("fork");
                    t["lineage"]["sideChat"] = json!(true);
                    t["pendingRuntimeRequest"] = json!({"id": "r", "kind": "user_input", "createdAt": "2026-11-13T09:00:00.000Z"});
                }),
            ],
            None,
        );
        assert_eq!(
            chat.subagent_request("root"),
            Some(PendingSubagentRequest::UserInput)
        );
    }

    #[test]
    fn child_approval_threads_walk_subagents_side_chats_and_delegated_tasks() {
        let state = snapshot(
            vec![
                thread_json("root", "p", |_| {}),
                thread_json(
                    "mid",
                    "p",
                    child_of("root", |t| {
                        t["title"] = json!("Subagent: /root/review_one");
                        t["pendingRuntimeRequest"]["kind"] = json!("user_input");
                    }),
                ),
                thread_json(
                    "leaf",
                    "p",
                    child_of("mid", |t| t["title"] = json!("Subagent: /root/review_one")),
                ),
                thread_json("chat", "p", |t| {
                    t["lineage"]["parentThreadId"] = json!("root");
                    t["lineage"]["relationshipToParent"] = json!("fork");
                    t["lineage"]["sideChat"] = json!(true);
                    t["title"] = json!("Side chat");
                    t["pendingRuntimeRequest"] = json!({"id": "side-permission", "kind": "permission", "createdAt": "2026-11-13T09:00:00.000Z"});
                }),
                thread_json("task", "p", |t| {
                    t["delegatedFrom"] =
                        json!({"environmentId": "env-b", "threadId": "root", "title": "Root"});
                    t["status"] = json!("running");
                    t["title"] = json!("Review #278");
                    t["pendingRuntimeRequest"] = json!({"id": "task-command", "kind": "command", "createdAt": "2026-11-13T09:00:00.000Z"});
                }),
                thread_json("other", "p", child_of("elsewhere", |_| {})),
            ],
            None,
        );
        let children = state.child_approval_threads("root");
        assert_eq!(
            children
                .iter()
                .map(|child| child.request_id.as_str())
                .collect::<Vec<_>>(),
            ["side-permission", "task-command", "r"]
        );
        let found: Vec<(String, String)> = children.into_iter().map(|c| (c.id, c.title)).collect();
        // `mid` only asks a question; `leaf` is two levels down; `other` belongs to another parent.
        assert_eq!(
            found,
            [
                ("chat".to_owned(), "Side chat".to_owned()),
                ("task".to_owned(), "Review #278".to_owned()),
                ("leaf".to_owned(), "Review One".to_owned()),
            ]
        );
        assert!(state.child_approval_threads("other").is_empty());
    }

    #[test]
    fn a_delegated_tasks_approval_flags_the_thread_that_delegated_it_until_answered() {
        let task = |id: &'static str, parent: &'static str, kind: Option<&'static str>| {
            thread_json(id, "p", move |t| {
                t["delegatedFrom"] =
                    json!({"environmentId": "env-b", "threadId": parent, "title": "P"});
                t["status"] = json!("running");
                if let Some(kind) = kind {
                    t["pendingRuntimeRequest"] =
                        json!({"id": "r", "kind": kind, "createdAt": "2026-11-13T09:00:00.000Z"});
                }
            })
        };
        let mut state = snapshot(
            vec![
                thread_json("parent", "p", |_| {}),
                task("task", "parent", Some("command")),
                thread_json("asker-parent", "p", |_| {}),
                task("asker", "asker-parent", Some("user_input")),
                thread_json("nested-parent", "p", |_| {}),
                task("nested", "nested-parent", None),
                thread_json("leaf", "p", child_of("nested", |_| {})),
            ],
            None,
        );
        assert_eq!(
            state.subagent_request("parent"),
            Some(PendingSubagentRequest::Approval)
        );
        assert_eq!(state.activity("parent"), ThreadActivity::NeedsAttention);
        // The coordinator answers a task's questions; a subagent's approval in the task needs the user.
        assert_eq!(state.subagent_request("asker-parent"), None);
        assert_eq!(
            state.subagent_request("nested-parent"),
            Some(PendingSubagentRequest::Approval)
        );

        let answered = task("task", "parent", None);
        state.apply(
            from_json(json!({"kind": "thread.updated", "sequence": 8, "location": "active", "thread": answered}))
                .expect("update decodes"),
        );
        assert_eq!(state.subagent_request("parent"), None);
        assert_ne!(state.activity("parent"), ThreadActivity::NeedsAttention);
    }

    #[test]
    fn a_subagent_that_is_not_running_or_is_provider_native_asks_nothing_of_the_parent() {
        let state = snapshot(
            vec![
                thread_json("root", "p", |_| {}),
                thread_json(
                    "done",
                    "p",
                    child_of("root", |t| t["status"] = json!("completed")),
                ),
                thread_json(
                    "native",
                    "p",
                    child_of("root", |t| t["creationSource"] = json!("provider")),
                ),
                thread_json(
                    "auth",
                    "p",
                    child_of("root", |t| {
                        t["pendingRuntimeRequest"]["kind"] = json!("auth_refresh");
                    }),
                ),
            ],
            None,
        );
        assert_eq!(state.subagent_request("root"), None);
    }

    #[test]
    fn a_delegated_task_shows_under_its_listed_parent_and_a_fork_is_listed() {
        let delegated = |t: &mut Value| {
            t["delegatedFrom"] =
                json!({"environmentId": "env-b", "threadId": "parent", "title": "Parent"});
        };
        let state = snapshot(
            vec![
                thread_json("parent", "p", |_| {}),
                thread_json("task", "p", delegated),
                thread_json("fork", "p", |t| {
                    t["lineage"]["parentThreadId"] = json!("parent");
                    t["lineage"]["relationshipToParent"] = json!("fork");
                }),
            ],
            None,
        );
        let mut listed: Vec<String> = state
            .top_level_active_threads()
            .map(|t| t.id.clone())
            .collect();
        listed.sort();
        assert_eq!(listed, ["fork", "parent"]);
        assert_eq!(state.listed_ancestor("task"), Some("parent"));
        assert_eq!(state.listed_ancestor("fork"), Some("fork"));
    }

    #[test]
    fn delegated_children_remain_openable_and_unlisted_with_an_archived_or_absent_parent() {
        let delegated = |parent: &'static str| {
            move |t: &mut Value| {
                t["delegatedFrom"] =
                    json!({"environmentId": "env-b", "threadId": parent, "title": "P"});
            }
        };
        let state = snapshot(
            vec![
                thread_json("archived-parent", "p", |t| {
                    t["archivedAt"] = json!("2026-11-14T09:00:00.000Z")
                }),
                thread_json("orphan", "p", delegated("elsewhere")),
                thread_json("settled-child", "p", |t| {
                    delegated("elsewhere")(t);
                    t["settledAt"] = json!("2026-11-15T09:00:00.000Z");
                }),
                thread_json("task", "p", delegated("archived-parent")),
            ],
            None,
        );
        assert!(state.top_level_active_threads().next().is_none());
        assert!(state.find_thread("orphan").is_some());
        assert!(state.find_thread("settled-child").is_some());
        assert_eq!(ids(&state.all_settled_threads()), ["archived-parent"]);
        assert_eq!(state.listed_ancestor("task"), Some("archived-parent"));
    }

    fn settled(id: &str, at: &str) -> Value {
        thread_json(id, "p", |t| {
            t["settledOverride"] = json!("settled");
            t["settledAt"] = json!(at);
        })
    }

    fn cut() -> Value {
        json!({"before": "2026-11-10T00:00:00.000Z", "asOfSequence": 7, "counts": [{"projectId": "p", "count": 30}, {"projectId": "q", "count": 4}]})
    }

    fn older_page(first: usize, count: usize) -> OlderSettledPage {
        let threads: Vec<Value> = (first..first + count)
            .map(|n| {
                settled(
                    &format!("old-{n:03}"),
                    &format!("2026-11-09T00:{:02}:00.000Z", 59 - n),
                )
            })
            .collect();
        from_json(json!({"snapshotSequence": 7, "threads": threads, "counts": []}))
            .expect("page decodes")
    }

    #[test]
    fn the_shelf_counts_what_the_snapshot_left_out_minus_what_it_holds() {
        let state = snapshot(
            vec![
                settled("new", "2026-11-12T00:00:00.000Z"),
                settled("old-held", "2026-11-09T00:00:00.000Z"),
            ],
            Some(cut()),
        );
        // 30 older in `p`, one of them held; `q` has 4 and holds none.
        assert_eq!(state.unloaded_older_settled(None), 33);
        assert_eq!(
            state.unloaded_older_settled(Some(&HashSet::from(["p".to_owned()]))),
            29
        );
        assert_eq!(state.unloaded_older_settled(Some(&HashSet::new())), 0);
        assert_eq!(snapshot(vec![], None).unloaded_older_settled(None), 0);
    }

    #[test]
    fn a_project_with_only_omitted_filings_has_an_older_page() {
        let mut older = cut();
        older["filedCounts"] =
            json!([{"projectId":"p","orbitProject":{"id":85,"slug":"mini"},"count":2}]);
        let mut state = snapshot(vec![], Some(older));
        let key = orbit_filing_key(85);
        assert_eq!(
            state.unloaded_older_settled(Some(&HashSet::from([key.clone()]))),
            2
        );
        assert_eq!(
            state.unloaded_older_settled(Some(&HashSet::from(["p".to_owned()]))),
            28
        );
        state.set_older_scope(Some(vec![key]));
        let request = state.next_older_page(0, 10).expect("filed threads omitted");
        assert_eq!(request.payload()["projectIds"], json!([]));
        assert_eq!(request.payload()["orbitProjectIds"], json!([85]));
    }

    #[test]
    fn pages_read_below_the_cut_until_the_shelf_lists_enough_and_a_short_page_ends_it() {
        let mut state = snapshot(
            vec![settled("new", "2026-11-12T00:00:00.000Z")],
            Some(cut()),
        );
        assert!(
            state.next_older_page(1, 1).is_none(),
            "nothing is wanted yet"
        );
        let first = state.next_older_page(1, 10).expect("a page is wanted");
        assert_eq!(first.before.settled_at, "2026-11-10T00:00:00.000Z");
        assert_eq!(first.before.thread_id, None);
        state.older_page_started(&first);
        assert!(state.next_older_page(1, 10).is_none(), "one read at a time");
        state.apply_older_page(&first, older_page(0, OLDER_SETTLED_PAGE_SIZE));
        assert_eq!(state.older_settled().loaded, OLDER_SETTLED_PAGE_SIZE);
        let second = state.next_older_page(26, 36).expect("the chain goes on");
        assert_eq!(second.before.thread_id.as_deref(), Some("old-024"));
        state.older_page_started(&second);
        state.apply_older_page(&second, older_page(25, 3));
        assert!(
            state.next_older_page(29, 36).is_none(),
            "a short page ends the chain"
        );
        assert!(state.older_settled().frontier.is_none());
        assert_eq!(state.top_level_settled_threads().len(), 29);
    }

    #[test]
    fn rows_below_the_frontier_wait_and_the_list_is_newest_settle_first() {
        let mut state = snapshot(
            vec![
                settled("a", "2026-11-12T00:00:00.000Z"),
                settled("b", "2026-11-12T00:00:00.000Z"),
                settled("c", "2026-11-13T00:00:00.000Z"),
            ],
            Some(cut()),
        );
        assert_eq!(ids(&state.top_level_settled_threads()), ["c", "a", "b"]);
        // A thread that settles below the cut mid-session is not listed before its range loads.
        let late = thread_json("late", "p", |t| {
            t["settledOverride"] = json!("settled");
            t["settledAt"] = json!("2026-11-01T00:00:00.000Z");
        });
        let item: OrchestrationV2ShellStreamItem = from_json(json!({
            "kind": "thread.updated", "sequence": 8, "location": "active", "thread": late
        }))
        .expect("update decodes");
        state.apply(item);
        assert_eq!(state.top_level_settled_threads().len(), 3);
        assert_eq!(state.unloaded_older_settled(None), 33, "it counts as held");
    }

    #[test]
    fn a_new_snapshot_or_scope_drops_the_pages_and_an_old_answer_is_ignored() {
        let mut state = snapshot(vec![], Some(cut()));
        let request = state.next_older_page(0, 10).expect("wanted");
        state.older_page_started(&request);
        state.set_older_scope(Some(vec!["q".to_owned(), "p".to_owned()]));
        state.apply_older_page(&request, older_page(0, 3));
        assert_eq!(
            state.older_settled().loaded,
            0,
            "the answer was for the old scope"
        );
        let scoped = state.next_older_page(0, 10).expect("wanted again");
        assert_eq!(
            scoped.project_ids,
            Some(vec!["p".to_owned(), "q".to_owned()])
        );
        state.older_page_failed(&scoped);
        assert_eq!(state.older_settled().status, PageStatus::Failed);
        assert!(state.next_older_page(0, 10).is_none());
        state.retry_older_page();
        assert!(state.next_older_page(0, 10).is_some());
    }

    #[test]
    fn project_for_thread_scopes_colliding_project_ids_by_environment() {
        let mut primary = ShellState::default();
        primary.name_environment("env-primary");

        let shared_pid = "project:697001a97dde0d09";
        let dlf_project: ProjectShell = from_json(json!({
            "id": shared_pid,
            "title": "dlf-leden",
            "workspaceRoot": "/srv/workspace",
            "scripts": [],
            "createdAt": "2026-11-30T15:06:47.684Z",
            "updatedAt": "2026-11-30T15:06:47.684Z"
        }))
        .expect("dlf project");
        let orbit_project: ProjectShell = from_json(json!({
            "id": shared_pid,
            "title": "Orbit Panel",
            "workspaceRoot": "/srv/workspace",
            "scripts": [],
            "createdAt": "2026-11-30T10:31:11.006Z",
            "updatedAt": "2026-11-30T10:31:11.006Z"
        }))
        .expect("orbit project");

        let mut dlf_raw = settled("thread-dlf", "2026-12-01T10:00:00Z");
        dlf_raw["projectId"] = json!(shared_pid);
        let dlf_thread: ThreadShell = from_json(dlf_raw).expect("dlf thread");
        let mut orbit_raw = settled("thread-orbit", "2026-12-01T11:00:00Z");
        orbit_raw["projectId"] = json!(shared_pid);
        let orbit_thread: ThreadShell = from_json(orbit_raw).expect("orbit thread");

        let dlf_shell =
            ShellState::from_parts(vec![dlf_project], vec![dlf_thread], vec![], Some(1));
        let orbit_shell =
            ShellState::from_parts(vec![orbit_project], vec![orbit_thread], vec![], Some(1));

        primary.extend_with_environments([("env-dlf", &dlf_shell), ("env-orbit", &orbit_shell)]);

        assert_eq!(
            primary
                .project_for_thread("thread-dlf", shared_pid)
                .map(|p| p.title.as_str()),
            Some("dlf-leden")
        );
        assert_eq!(
            primary
                .project_for_thread("thread-orbit", shared_pid)
                .map(|p| p.title.as_str()),
            Some("Orbit Panel")
        );
    }
}
