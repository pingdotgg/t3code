//! Project rows.

use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

use super::{StoreRead, StoreResult, Tx, err, parse};

/// A new `Project` row (`packages/contracts/src/project.ts`).
pub(crate) fn new_project(id: &str, title: &str, workspace_root: &str, now: &str) -> Value {
    json!({
        "id": id,
        "title": title,
        "workspaceRoot": workspace_root,
        "defaultModelSelection": null,
        "scripts": [],
        "createdAt": now,
        "updatedAt": now,
        "deletedAt": null,
    })
}

/// The shell row of a project: the `Project` without `deletedAt`.
pub(super) fn shell_project(project: &Value) -> Value {
    let mut row = project.clone();
    if let Some(map) = row.as_object_mut() {
        map.remove("deletedAt");
    }
    row
}

impl StoreRead<'_> {
    pub(crate) fn project(&self, project_id: &str) -> StoreResult<Option<Value>> {
        let row: Option<String> = self
            .conn
            .prepare_cached("SELECT body FROM projects WHERE id = ?1")
            .map_err(err)?
            .query_row([project_id], |row| row.get(0))
            .optional()
            .map_err(err)?;
        Ok(row
            .map(parse)
            .transpose()?
            .filter(|p| p["deletedAt"].is_null()))
    }
}

impl Tx<'_> {
    /// A project that was not deleted.
    pub(crate) fn project(&self, project_id: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .project_any(project_id)?
            .filter(|p| p["deletedAt"].is_null()))
    }

    /// A project row, deleted or not.
    pub(crate) fn project_any(&self, project_id: &str) -> StoreResult<Option<Value>> {
        self.tx
            .query_row(
                "SELECT body FROM projects WHERE id = ?1",
                [project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(err)?
            .map(parse)
            .transpose()
    }

    /// The project row that owns `workspace_root`, deleted or not. Rows an older version stored
    /// unnormalized (`/work/repo/.`) are found by their normalized folder, a live one first.
    pub(crate) fn project_by_root(&self, workspace_root: &str) -> StoreResult<Option<Value>> {
        let exact = self
            .tx
            .query_row(
                "SELECT body FROM projects WHERE workspace_root = ?1",
                [workspace_root],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(err)?
            .map(parse)
            .transpose()?;
        if exact.as_ref().is_some_and(|p| p["deletedAt"].is_null()) {
            return Ok(exact);
        }
        let wanted = crate::projects::normalize_workspace_root(workspace_root);
        let mut statement = self.tx.prepare("SELECT body FROM projects").map_err(err)?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(err)?;
        let mut deleted = None;
        for row in rows {
            let project = parse(row.map_err(err)?)?;
            let root = project["workspaceRoot"].as_str().unwrap_or_default();
            if crate::projects::normalize_workspace_root(root) != wanted {
                continue;
            }
            if project["deletedAt"].is_null() {
                return Ok(Some(project));
            }
            deleted.get_or_insert(project);
        }
        Ok(exact.or(deleted))
    }

    /// Writes a project row and its shell change: `project.updated`, or `project.removed`
    /// when the body has `deletedAt`. A deleted row that held the same folder gives way.
    pub(crate) fn put_project(&mut self, project: &Value) -> StoreResult<u64> {
        let id = project["id"].as_str().unwrap_or_default();
        let root = project["workspaceRoot"].as_str().unwrap_or_default();
        self.tx
            .execute(
                "DELETE FROM projects WHERE workspace_root = ?1 AND id != ?2",
                params![root, id],
            )
            .map_err(err)?;
        self.tx
            .execute(
                "INSERT INTO projects (id, workspace_root, body) VALUES (?1, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET workspace_root = ?2, body = ?3",
                params![id, root, project.to_string()],
            )
            .map_err(err)?;
        let seq = self.alloc();
        let item = if project["deletedAt"].is_null() {
            json!({"kind": "project.updated", "sequence": seq, "project": shell_project(project)})
        } else {
            json!({"kind": "project.removed", "sequence": seq, "projectId": id})
        };
        self.tx
            .execute(
                "INSERT INTO shell_changes (seq, item) VALUES (?1, ?2)",
                params![seq as i64, item.to_string()],
            )
            .map_err(err)?;
        self.shell_written = true;
        Ok(seq)
    }

    /// The id recorded as the No project's, if any.
    pub(crate) fn scratch_project_id(&self) -> StoreResult<Option<String>> {
        self.tx
            .query_row(
                "SELECT project_id FROM scratch_project WHERE only = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)
    }

    pub(crate) fn set_scratch_project_id(&mut self, project_id: &str) -> StoreResult<()> {
        self.tx
            .execute(
                "INSERT INTO scratch_project (only, project_id) VALUES (1, ?1)
                 ON CONFLICT(only) DO UPDATE SET project_id = ?1",
                [project_id],
            )
            .map_err(err)?;
        Ok(())
    }

    /// Thread ids of one project, archived included, newest first.
    pub(crate) fn project_thread_ids(&self, project_id: &str) -> StoreResult<Vec<String>> {
        let mut stmt = self
            .tx
            .prepare(
                "SELECT id FROM threads WHERE project_id = ?1 AND deleted = 0 ORDER BY rowid DESC",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map([project_id], |row| row.get::<_, String>(0))
            .map_err(err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(err)?;
        Ok(rows)
    }

    /// Adds a project for `workspace_root` unless a row (even a deleted one) has it, so a
    /// project a client removed stays removed after a restart. Returns its id.
    pub(crate) fn ensure_project(
        &mut self,
        id: &str,
        title: &str,
        workspace_root: &str,
    ) -> StoreResult<String> {
        if let Some(existing) = self.project_by_root(workspace_root)? {
            return Ok(existing["id"].as_str().unwrap_or(id).to_owned());
        }
        let id = self.free_project_id(id, workspace_root)?;
        let project = new_project(&id, title, workspace_root, &self.now);
        self.put_project(&project)?;
        Ok(id)
    }

    /// `id` for a new project on `workspace_root`, or a fresh one when a row on another folder
    /// has it: ids come from a folder, and a moved project (the No project) keeps the id of its
    /// first folder.
    pub(crate) fn free_project_id(&self, id: &str, workspace_root: &str) -> StoreResult<String> {
        let taken = self.project_any(id)?.is_some_and(|p| {
            crate::projects::normalize_workspace_root(
                p["workspaceRoot"].as_str().unwrap_or_default(),
            ) != crate::projects::normalize_workspace_root(workspace_root)
        });
        Ok(if taken {
            conn_support::uuid_v4()
        } else {
            id.to_owned()
        })
    }
}
