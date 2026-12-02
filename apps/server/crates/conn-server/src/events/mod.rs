//! Domain events broadcast by `conn-server`'s Laravel-backed services.

/// Emitted whenever a project's annotations change (create, remove, claim, complete, or release).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnnotationChanged {
    pub project_id: String,
    pub revision: u64,
}
