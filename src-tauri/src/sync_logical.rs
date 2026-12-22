use rusqlite::{Connection, OptionalExtension};
use serde::de::Deserializer;
use serde::ser::Serializer;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const SYNC_FORMAT_VERSION: u8 = 1;
const SYNC_DIR: &str = "sync";

/// Distinguishes a missing JSON key from an explicit `null`.
/// Older sync files omit later-added fields; importing those must not wipe
/// local values that still share the same `updated_at`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) enum FieldUpdate<T> {
    #[default]
    Absent,
    Set(Option<T>),
}

impl<T> FieldUpdate<T> {
    fn from_local(value: Option<T>) -> Self {
        FieldUpdate::Set(value)
    }

    fn merge(&self, local: Option<T>, remote_wins: bool) -> Option<T>
    where
        T: Clone,
    {
        match self {
            FieldUpdate::Absent => local,
            FieldUpdate::Set(value) if remote_wins => value.clone(),
            FieldUpdate::Set(value) => match (&local, value) {
                (None, Some(_)) => value.clone(),
                _ => local,
            },
        }
    }
}

impl<'de, T> Deserialize<'de> for FieldUpdate<T>
where
    T: Deserialize<'de>,
{
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(FieldUpdate::Set(Option::<T>::deserialize(deserializer)?))
    }
}

impl<T: Serialize> Serialize for FieldUpdate<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            FieldUpdate::Absent => serializer.serialize_none(),
            FieldUpdate::Set(value) => value.serialize(serializer),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SyncEnvelope<T> {
    pub v: u8,
    pub updated_at: i64,
    pub deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncTask {
    pub id: String,
    pub title: String,
    pub notes: String,
    pub status: String,
    pub priority: String,
    pub sort_order: i64,
    pub parent_id: Option<String>,
    pub category_id: Option<String>,
    pub estimate_pomodoros: i64,
    pub due_at: Option<i64>,
    pub start_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub recurrence: FieldUpdate<String>,
    #[serde(default)]
    pub recurrence_source_id: FieldUpdate<String>,
    #[serde(default)]
    pub recurrence_occurrence: FieldUpdate<String>,
    #[serde(default)]
    pub checkin_weekdays: FieldUpdate<String>,
    #[serde(default)]
    pub deleted_at: FieldUpdate<i64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SyncCategory {
    pub id: String,
    pub name: String,
    pub color: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncPomodoroSession {
    pub id: String,
    pub task_id: String,
    pub kind: String,
    pub planned_seconds: i64,
    pub started_at: i64,
    pub ended_at: i64,
    pub completed: bool,
    pub credit: f64,
    /// Part of the real pomodoro count when several tasks shared it. Absent in
    /// files from older versions, which means the same as `credit`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share: Option<f64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SyncHabitCheckin {
    pub task_id: String,
    pub day: String,
    pub note: String,
    pub created_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SyncHabitCheckinItem {
    pub habit_id: String,
    pub task_id: String,
    pub day: String,
}

pub fn sync_root(data_dir: &Path) -> PathBuf {
    data_dir.join(SYNC_DIR)
}

pub fn record_tombstone(conn: &Connection, kind: &str, entity_id: &str) -> Result<(), String> {
    record_tombstone_at(conn, kind, entity_id, now_ms())
}

fn record_tombstone_at(
    conn: &Connection,
    kind: &str,
    entity_id: &str,
    updated_at: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_tombstones (kind, entity_id, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(kind, entity_id) DO UPDATE SET updated_at = MAX(updated_at, excluded.updated_at)",
        rusqlite::params![kind, entity_id, updated_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn ensure_data_gitignore(data_dir: &Path) -> Result<(), String> {
    let path = data_dir.join(".gitignore");
    const DB_LINES: &str = "abyss.db\nabyss.db-wal\nabyss.db-shm\nabyss.db-journal\n";
    const LOCAL_ONLY: &str = "sync/app_settings/\n";
    let mut existing = if path.is_file() {
        fs::read_to_string(&path).unwrap_or_default()
    } else {
        String::new()
    };
    let mut changed = false;
    if !existing.contains("abyss.db") {
        existing.push_str(DB_LINES);
        changed = true;
    }
    if !existing.contains("sync/app_settings") {
        existing.push_str(LOCAL_ONLY);
        changed = true;
    }
    if changed {
        fs::write(&path, existing).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn git_command_hidden() -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn untrack_database_from_git(data_dir: &Path) -> Result<(), String> {
    if !data_dir.join(".git").exists() {
        return Ok(());
    }
    let _ = git_command_hidden()
        .args(["rm", "--cached", "-f", "abyss.db"])
        .current_dir(data_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    for name in ["abyss.db-wal", "abyss.db-shm", "abyss.db-journal"] {
        let _ = git_command_hidden()
            .args(["rm", "--cached", "-f", name])
            .current_dir(data_dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    Ok(())
}

pub fn import_logical(conn: &Connection, data_dir: &Path) -> Result<(), String> {
    let root = sync_root(data_dir);
    if !root.join("VERSION").is_file() {
        return Ok(());
    }
    // Categories before tasks: tasks.category_id has a FK to categories(id).
    import_categories(conn, &root)?;
    import_tasks(conn, &root)?;
    import_pomodoro_sessions(conn, &root)?;
    import_habit_checkins(conn, &root)?;
    import_habit_checkin_items(conn, &root)?;
    Ok(())
}

pub fn export_logical(conn: &Connection, data_dir: &Path) -> Result<(), String> {
    let root = sync_root(data_dir);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    fs::write(root.join("VERSION"), format!("{SYNC_FORMAT_VERSION}\n")).map_err(|e| e.to_string())?;
    export_tasks(conn, &root)?;
    export_categories(conn, &root)?;
    export_pomodoro_sessions(conn, &root)?;
    export_habit_checkins(conn, &root)?;
    export_habit_checkin_items(conn, &root)?;
    remove_local_only_sync_dirs(&root)?;
    export_tombstones(conn, &root)?;
    Ok(())
}

/// Per-device settings live only in local `app_settings`; drop any legacy Git tree.
fn remove_local_only_sync_dirs(root: &Path) -> Result<(), String> {
    let dir = root.join("app_settings");
    if dir.is_dir() {
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // Single-line canonical JSON so Mac/Android/git diffs only reflect data, not layout.
    let mut raw = serde_json::to_string(value).map_err(|e| e.to_string())?;
    raw.push('\n');
    fs::write(path, raw).map_err(|e| e.to_string())?;
    Ok(())
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|e| format!("{}: {e}", path.display()))
}

fn local_task_updated_at(conn: &Connection, id: &str) -> Result<Option<i64>, String> {
    conn.query_row(
        "SELECT updated_at FROM tasks WHERE id = ?1",
        [id],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn tombstone_updated_at(conn: &Connection, kind: &str, entity_id: &str) -> Result<Option<i64>, String> {
    conn.query_row(
        "SELECT updated_at FROM sync_tombstones WHERE kind = ?1 AND entity_id = ?2",
        rusqlite::params![kind, entity_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// A live row newer than a delete wins. Drop that stale tombstone so the next
/// export does not publish the delete again.
fn drop_stale_tombstone(
    conn: &Connection,
    kind: &str,
    entity_id: &str,
    live_updated_at: i64,
) -> Result<(), String> {
    conn.execute(
        "DELETE FROM sync_tombstones WHERE kind = ?1 AND entity_id = ?2 AND updated_at <= ?3",
        rusqlite::params![kind, entity_id, live_updated_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn apply_task_delete(conn: &Connection, id: &str, updated_at: i64) -> Result<(), String> {
    if tombstone_updated_at(conn, "task", id)?.is_some_and(|ts| ts > updated_at) {
        return Ok(());
    }
    let local = local_task_updated_at(conn, id)?;
    if let Some(ts) = local {
        if ts > updated_at {
            drop_stale_tombstone(conn, "task", id, ts)?;
            return Ok(());
        }
    }
    conn.execute("DELETE FROM tasks WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    record_tombstone_at(conn, "task", id, updated_at)?;
    Ok(())
}

fn task_exists(conn: &Connection, id: &str) -> Result<bool, String> {
    let n: i64 = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(n != 0)
}

fn category_exists(conn: &Connection, id: &str) -> Result<bool, String> {
    let n: i64 = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(n != 0)
}

fn local_task_extensions(
    conn: &Connection,
    id: &str,
) -> Result<
    Option<(
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i64>,
    )>,
    String,
> {
    conn.query_row(
        "SELECT recurrence, recurrence_source_id, recurrence_occurrence, checkin_weekdays, deleted_at
         FROM tasks WHERE id = ?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Keep a soft-deleted task row. `deleted: true` plus a payload must not purge it.
fn apply_soft_deleted_task(conn: &Connection, env: &SyncEnvelope<SyncTask>) -> Result<(), String> {
    let Some(data) = env.data.clone() else {
        return Ok(());
    };
    let mut data = data;
    if !matches!(data.deleted_at, FieldUpdate::Set(Some(_))) {
        let stamp = env.updated_at.max(data.updated_at).max(1);
        data.deleted_at = FieldUpdate::Set(Some(stamp));
    }
    apply_task(
        conn,
        &SyncEnvelope {
            v: env.v,
            updated_at: env.updated_at,
            deleted: false,
            data: Some(data),
        },
    )
}

fn apply_task(conn: &Connection, env: &SyncEnvelope<SyncTask>) -> Result<(), String> {
    if env.deleted {
        if let Some(t) = env.data.as_ref() {
            return apply_task_delete(conn, &t.id, env.updated_at);
        }
        return Ok(());
    }
    if env.data.is_none() {
        return Ok(());
    }
    let t = env.data.as_ref().unwrap();
    let remote_ts = env.updated_at.max(t.updated_at);
    if tombstone_updated_at(conn, "task", &t.id)?.is_some_and(|ts| ts > remote_ts) {
        return Ok(());
    }
    let local_ts = local_task_updated_at(conn, &t.id)?;
    if local_ts.is_some_and(|ts| ts > remote_ts) {
        drop_stale_tombstone(conn, "task", &t.id, local_ts.unwrap())?;
        return Ok(());
    }
    let remote_wins = local_ts.map(|ts| remote_ts > ts).unwrap_or(true);
    let local_ext = local_task_extensions(conn, &t.id)?.unwrap_or((None, None, None, None, None));
    let recurrence = t.recurrence.merge(local_ext.0, remote_wins);
    let recurrence_source_id = t.recurrence_source_id.merge(local_ext.1, remote_wins);
    let recurrence_occurrence = t.recurrence_occurrence.merge(local_ext.2, remote_wins);
    let checkin_weekdays = t.checkin_weekdays.merge(local_ext.3, remote_wins);
    let deleted_at = t.deleted_at.merge(local_ext.4, remote_wins);
    // Dangling category refs must not abort the whole sync (partial trees / race).
    let category_id = match t.category_id.as_ref() {
        Some(cid) if category_exists(conn, cid)? => Some(cid.clone()),
        _ => None,
    };
    if !remote_wins {
        // Same timestamp: only fill extension fields that local is still missing.
        conn.execute(
            "UPDATE tasks SET
             recurrence = COALESCE(recurrence, ?1),
             recurrence_source_id = COALESCE(recurrence_source_id, ?2),
             recurrence_occurrence = COALESCE(recurrence_occurrence, ?3),
             checkin_weekdays = COALESCE(checkin_weekdays, ?4),
             deleted_at = ?5
             WHERE id = ?6",
            rusqlite::params![
                recurrence,
                recurrence_source_id,
                recurrence_occurrence,
                checkin_weekdays,
                deleted_at,
                t.id
            ],
        )
        .map_err(|e| e.to_string())?;
        drop_stale_tombstone(conn, "task", &t.id, remote_ts)?;
        return Ok(());
    }
    conn.execute(
        "INSERT INTO tasks (id, title, notes, status, priority, sort_order, parent_id, category_id,
         estimate_pomodoros, due_at, start_at, completed_at, created_at, updated_at,
         recurrence, recurrence_source_id, recurrence_occurrence, checkin_weekdays, deleted_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
         ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, notes=excluded.notes, status=excluded.status, priority=excluded.priority,
         sort_order=excluded.sort_order, parent_id=excluded.parent_id, category_id=excluded.category_id,
         estimate_pomodoros=excluded.estimate_pomodoros, due_at=excluded.due_at, start_at=excluded.start_at,
         completed_at=excluded.completed_at, created_at=excluded.created_at, updated_at=excluded.updated_at,
         recurrence=excluded.recurrence, recurrence_source_id=excluded.recurrence_source_id,
         recurrence_occurrence=excluded.recurrence_occurrence,
         checkin_weekdays=excluded.checkin_weekdays, deleted_at=excluded.deleted_at",
        rusqlite::params![
            t.id,
            t.title,
            t.notes,
            t.status,
            t.priority,
            t.sort_order,
            t.parent_id,
            category_id,
            t.estimate_pomodoros,
            t.due_at,
            t.start_at,
            t.completed_at,
            t.created_at,
            t.updated_at,
            recurrence,
            recurrence_source_id,
            recurrence_occurrence,
            checkin_weekdays,
            deleted_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    drop_stale_tombstone(conn, "task", &t.id, remote_ts)?;
    Ok(())
}

fn import_tasks(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("tasks");
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let env: SyncEnvelope<SyncTask> =
            read_json(&path)?.ok_or_else(|| format!("empty task sync file {}", path.display()))?;
        if env.deleted {
            if env.data.is_some() {
                // Soft-delete. Older phone sync only understands `deleted: true`
                // and drops the row, which stops a removed template from spawning.
                // Clients that know `deleted_at` keep the row in the deleted list.
                apply_soft_deleted_task(conn, &env)?;
            } else {
                let id = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                let updated_at = if env.updated_at > 0 {
                    env.updated_at
                } else {
                    now_ms()
                };
                apply_task_delete(conn, &id, updated_at)?;
            }
            continue;
        }
        apply_task(conn, &env)?;
    }
    Ok(())
}

fn export_tasks(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("tasks");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut keep = std::collections::HashSet::new();
    let mut stmt = conn
        .prepare(
            "SELECT id, title, notes, status, priority, sort_order, parent_id, category_id,
             estimate_pomodoros, due_at, start_at, completed_at, created_at, updated_at,
             recurrence, recurrence_source_id, recurrence_occurrence, checkin_weekdays, deleted_at FROM tasks",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SyncTask {
                id: row.get(0)?,
                title: row.get(1)?,
                notes: row.get(2)?,
                status: row.get(3)?,
                priority: row.get(4)?,
                sort_order: row.get(5)?,
                parent_id: row.get(6)?,
                category_id: row.get(7)?,
                estimate_pomodoros: row.get(8)?,
                due_at: row.get(9)?,
                start_at: row.get(10)?,
                completed_at: row.get(11)?,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
                recurrence: FieldUpdate::from_local(row.get(14)?),
                recurrence_source_id: FieldUpdate::from_local(row.get(15)?),
                recurrence_occurrence: FieldUpdate::from_local(row.get(16)?),
                checkin_weekdays: FieldUpdate::from_local(row.get(17)?),
                deleted_at: FieldUpdate::from_local(row.get(18)?),
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let task = row.map_err(|e| e.to_string())?;
        keep.insert(task.id.clone());
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: task.updated_at,
            // Soft-deleted rows stay in the file with `deletedAt` set. The envelope
            // flag stays false: an older desktop treats `deleted: true` as a hard delete.
            deleted: false,
            data: Some(task.clone()),
        };
        write_json(&dir.join(format!("{}.json", task.id)), &env)?;
    }
    prune_json_dir(&dir, &keep)?;
    Ok(())
}

fn import_categories(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("categories");
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let env: SyncEnvelope<SyncCategory> =
            read_json(&path)?.ok_or_else(|| format!("empty category file {}", path.display()))?;
        let id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if env.deleted {
            if tombstone_updated_at(conn, "category", &id)?.is_some_and(|ts| ts > env.updated_at) {
                continue;
            }
            let local: Option<i64> = conn
                .query_row(
                    "SELECT updated_at FROM categories WHERE id = ?1",
                    [&id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if local.is_some_and(|ts| ts > env.updated_at) {
                continue;
            }
            conn.execute("DELETE FROM categories WHERE id = ?1", [&id])
                .map_err(|e| e.to_string())?;
            record_tombstone_at(conn, "category", &id, env.updated_at)?;
            continue;
        }
        let Some(c) = env.data else { continue };
        if tombstone_updated_at(conn, "category", &c.id)?.is_some_and(|ts| ts > env.updated_at) {
            continue;
        }
        let local: Option<i64> = conn
            .query_row(
                "SELECT updated_at FROM categories WHERE id = ?1",
                [&c.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if local.is_some_and(|ts| ts >= env.updated_at) {
            continue;
        }
        conn.execute(
            "INSERT INTO categories (id, name, color, created_at, updated_at) VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, color=excluded.color,
             created_at=excluded.created_at, updated_at=excluded.updated_at",
            rusqlite::params![c.id, c.name, c.color, c.created_at, c.updated_at],
        )
        .map_err(|e| e.to_string())?;
        drop_stale_tombstone(conn, "category", &c.id, env.updated_at)?;
    }
    Ok(())
}

fn export_categories(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("categories");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut keep = std::collections::HashSet::new();
    let mut stmt = conn
        .prepare("SELECT id, name, color, created_at, updated_at FROM categories")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SyncCategory {
                id: row.get(0)?,
                name: row.get(1)?,
                color: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let c = row.map_err(|e| e.to_string())?;
        keep.insert(c.id.clone());
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: c.updated_at,
            deleted: false,
            data: Some(c.clone()),
        };
        write_json(&dir.join(format!("{}.json", c.id)), &env)?;
    }
    prune_json_dir(&dir, &keep)?;
    Ok(())
}

fn import_pomodoro_sessions(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("pomodoro_sessions");
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let env: SyncEnvelope<SyncPomodoroSession> = match read_json(&path)? {
            Some(v) => v,
            None => continue,
        };
        let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
        if env.deleted {
            if tombstone_updated_at(conn, "pomodoro", &id)?.is_some_and(|ts| ts > env.updated_at) {
                continue;
            }
            let local: Option<i64> = conn
                .query_row(
                    "SELECT started_at FROM pomodoro_sessions WHERE id = ?1",
                    [&id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if local.is_some_and(|ts| ts > env.updated_at) {
                continue;
            }
            conn.execute("DELETE FROM pomodoro_sessions WHERE id = ?1", [&id])
                .map_err(|e| e.to_string())?;
            record_tombstone_at(conn, "pomodoro", &id, env.updated_at)?;
            continue;
        }
        let Some(s) = env.data else { continue };
        if tombstone_updated_at(conn, "pomodoro", &s.id)?.is_some_and(|ts| ts > env.updated_at) {
            continue;
        }
        // Task may already be deleted locally (or only on this device). Never fail the
        // whole sync on a dangling session — next export will prune / tombstone it.
        if !task_exists(conn, &s.task_id)? {
            continue;
        }
        let local: Option<i64> = conn
            .query_row(
                "SELECT started_at FROM pomodoro_sessions WHERE id = ?1",
                [&s.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if local.as_ref().is_some_and(|ts| *ts >= env.updated_at) {
            continue;
        }
        conn.execute(
            "INSERT INTO pomodoro_sessions (id, task_id, kind, planned_seconds, started_at, ended_at, completed, credit, share)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, kind=excluded.kind,
             planned_seconds=excluded.planned_seconds, started_at=excluded.started_at,
             ended_at=excluded.ended_at, completed=excluded.completed, credit=excluded.credit,
             share=excluded.share",
            rusqlite::params![
                s.id,
                s.task_id,
                s.kind,
                s.planned_seconds,
                s.started_at,
                s.ended_at,
                if s.completed { 1 } else { 0 },
                s.credit,
                s.share,
            ],
        )
        .map_err(|e| e.to_string())?;
        drop_stale_tombstone(conn, "pomodoro", &s.id, env.updated_at)?;
    }
    Ok(())
}

fn export_pomodoro_sessions(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("pomodoro_sessions");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut keep = std::collections::HashSet::new();
    let mut stmt = conn
        .prepare(
            "SELECT id, task_id, kind, planned_seconds, started_at, ended_at, completed, credit, share
             FROM pomodoro_sessions",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SyncPomodoroSession {
                id: row.get(0)?,
                task_id: row.get(1)?,
                kind: row.get(2)?,
                planned_seconds: row.get(3)?,
                started_at: row.get(4)?,
                ended_at: row.get(5)?,
                completed: row.get::<_, i64>(6)? != 0,
                credit: row.get(7)?,
                share: row.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let s = row.map_err(|e| e.to_string())?;
        keep.insert(s.id.clone());
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: s.started_at,
            deleted: false,
            data: Some(s.clone()),
        };
        write_json(&dir.join(format!("{}.json", s.id)), &env)?;
    }
    prune_json_dir(&dir, &keep)?;
    Ok(())
}

fn checkin_file_key(task_id: &str, day: &str) -> String {
    format!("{task_id}__{day}")
}

fn import_habit_checkins(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("habit_checkins");
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let env: SyncEnvelope<SyncHabitCheckin> = match read_json(&path)? {
            Some(v) => v,
            None => continue,
        };
        if env.deleted {
            if let Some(c) = env.data.as_ref() {
                let key = checkin_tombstone_id(&c.task_id, &c.day);
                if tombstone_updated_at(conn, "habit_checkin", &key)?
                    .is_some_and(|ts| ts > env.updated_at)
                {
                    continue;
                }
                let local: Option<i64> = conn
                    .query_row(
                        "SELECT created_at FROM habit_checkins WHERE task_id = ?1 AND day = ?2",
                        rusqlite::params![c.task_id, c.day],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if local.is_some_and(|ts| ts > env.updated_at) {
                    continue;
                }
                conn.execute(
                    "DELETE FROM habit_checkins WHERE task_id = ?1 AND day = ?2",
                    rusqlite::params![c.task_id, c.day],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "DELETE FROM habit_checkin_items WHERE habit_id = ?1 AND day = ?2",
                    rusqlite::params![c.task_id, c.day],
                )
                .map_err(|e| e.to_string())?;
                record_tombstone_at(conn, "habit_checkin", &key, env.updated_at)?;
            }
            continue;
        }
        let Some(c) = env.data else { continue };
        let key = checkin_tombstone_id(&c.task_id, &c.day);
        if tombstone_updated_at(conn, "habit_checkin", &key)?.is_some_and(|ts| ts > env.updated_at)
        {
            continue;
        }
        if !task_exists(conn, &c.task_id)? {
            continue;
        }
        let local: Option<i64> = conn
            .query_row(
                "SELECT created_at FROM habit_checkins WHERE task_id = ?1 AND day = ?2",
                rusqlite::params![c.task_id, c.day],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if local.is_some_and(|ts| ts >= env.updated_at) {
            continue;
        }
        conn.execute(
            "INSERT INTO habit_checkins (task_id, day, created_at, note) VALUES (?1,?2,?3,?4)
             ON CONFLICT(task_id, day) DO UPDATE SET created_at=excluded.created_at, note=excluded.note",
            rusqlite::params![c.task_id, c.day, c.created_at, c.note],
        )
        .map_err(|e| e.to_string())?;
        drop_stale_tombstone(conn, "habit_checkin", &key, c.created_at)?;
    }
    Ok(())
}

fn export_habit_checkins(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("habit_checkins");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut keep = std::collections::HashSet::new();
    let mut stmt = conn
        .prepare("SELECT task_id, day, note, created_at FROM habit_checkins")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SyncHabitCheckin {
                task_id: row.get(0)?,
                day: row.get(1)?,
                note: row.get(2)?,
                created_at: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let c = row.map_err(|e| e.to_string())?;
        let key = checkin_file_key(&c.task_id, &c.day);
        keep.insert(key.clone());
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: c.created_at,
            deleted: false,
            data: Some(c.clone()),
        };
        write_json(&dir.join(format!("{key}.json")), &env)?;
    }
    prune_json_dir(&dir, &keep)?;
    Ok(())
}

fn checkin_item_key(habit_id: &str, task_id: &str, day: &str) -> String {
    format!("{habit_id}__{task_id}__{day}")
}

/// Habit check-in items are immutable; use a stable envelope timestamp so Mac/phone exports match.
fn stable_checkin_item_updated_at(habit_id: &str, task_id: &str, day: &str) -> i64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in format!("{habit_id}\0{task_id}\0{day}").bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    i64::try_from(hash & 0x7fff_ffff_ffff_ffff).unwrap_or(1)
}

fn import_habit_checkin_items(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("habit_checkin_items");
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let env: SyncEnvelope<SyncHabitCheckinItem> = match read_json(&path)? {
            Some(v) => v,
            None => continue,
        };
        if env.deleted {
            if let Some(c) = env.data.as_ref() {
                conn.execute(
                    "DELETE FROM habit_checkin_items WHERE habit_id = ?1 AND task_id = ?2 AND day = ?3",
                    rusqlite::params![c.habit_id, c.task_id, c.day],
                )
                .map_err(|e| e.to_string())?;
            }
            continue;
        }
        let Some(c) = env.data else { continue };
        // Check-in items are derived from their parent habit check-in. A stale
        // item from another device must not resurrect after that parent was
        // unchecked locally.
        let parent_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM habit_checkins WHERE task_id = ?1 AND day = ?2)",
                rusqlite::params![c.habit_id, c.day],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())?
            != 0;
        if !parent_exists {
            continue;
        }
        if !task_exists(conn, &c.habit_id)? || !task_exists(conn, &c.task_id)? {
            continue;
        }
        conn.execute(
            "INSERT OR IGNORE INTO habit_checkin_items (habit_id, task_id, day) VALUES (?1,?2,?3)",
            rusqlite::params![c.habit_id, c.task_id, c.day],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn export_habit_checkin_items(conn: &Connection, root: &Path) -> Result<(), String> {
    let dir = root.join("habit_checkin_items");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut keep = std::collections::HashSet::new();
    let mut stmt = conn
        .prepare("SELECT habit_id, task_id, day FROM habit_checkin_items")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SyncHabitCheckinItem {
                habit_id: row.get(0)?,
                task_id: row.get(1)?,
                day: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let c = row.map_err(|e| e.to_string())?;
        let key = checkin_item_key(&c.habit_id, &c.task_id, &c.day);
        keep.insert(key.clone());
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: stable_checkin_item_updated_at(&c.habit_id, &c.task_id, &c.day),
            deleted: false,
            data: Some(c.clone()),
        };
        write_json(&dir.join(format!("{key}.json")), &env)?;
    }
    prune_json_dir(&dir, &keep)?;
    Ok(())
}

fn export_tombstones(conn: &Connection, root: &Path) -> Result<(), String> {
    let mut stmt = conn
        .prepare("SELECT kind, entity_id, updated_at FROM sync_tombstones")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (kind, entity_id, updated_at) = row.map_err(|e| e.to_string())?;
        let live = match kind.as_str() {
            "task" => local_task_updated_at(conn, &entity_id)?,
            "category" => conn
                .query_row(
                    "SELECT updated_at FROM categories WHERE id = ?1",
                    [&entity_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?,
            "pomodoro" => conn
                .query_row(
                    "SELECT started_at FROM pomodoro_sessions WHERE id = ?1",
                    [&entity_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?,
            "habit_checkin" => {
                let parts: Vec<&str> = entity_id.splitn(2, '\u{1f}').collect();
                if parts.len() == 2 {
                    conn.query_row(
                        "SELECT created_at FROM habit_checkins WHERE task_id = ?1 AND day = ?2",
                        rusqlite::params![parts[0], parts[1]],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(live_ts) = live {
            if live_ts >= updated_at {
                drop_stale_tombstone(conn, &kind, &entity_id, live_ts)?;
                continue;
            }
        }
        match kind.as_str() {
            "task" => {
                let env = SyncEnvelope::<SyncTask> {
                    v: SYNC_FORMAT_VERSION,
                    updated_at,
                    deleted: true,
                    data: None,
                };
                write_json(&root.join("tasks").join(format!("{entity_id}.json")), &env)?;
            }
            "category" => {
                let env = SyncEnvelope::<SyncCategory> {
                    v: SYNC_FORMAT_VERSION,
                    updated_at,
                    deleted: true,
                    data: None,
                };
                write_json(
                    &root.join("categories").join(format!("{entity_id}.json")),
                    &env,
                )?;
            }
            "pomodoro" => {
                let env = SyncEnvelope::<SyncPomodoroSession> {
                    v: SYNC_FORMAT_VERSION,
                    updated_at,
                    deleted: true,
                    data: None,
                };
                write_json(
                    &root.join("pomodoro_sessions").join(format!("{entity_id}.json")),
                    &env,
                )?;
            }
            "habit_checkin" => {
                let parts: Vec<&str> = entity_id.splitn(2, '\u{1f}').collect();
                if parts.len() == 2 {
                    let env = SyncEnvelope {
                        v: SYNC_FORMAT_VERSION,
                        updated_at,
                        deleted: true,
                        data: Some(SyncHabitCheckin {
                            task_id: parts[0].to_string(),
                            day: parts[1].to_string(),
                            note: String::new(),
                            created_at: updated_at,
                        }),
                    };
                    let key = checkin_file_key(parts[0], parts[1]);
                    write_json(&root.join("habit_checkins").join(format!("{key}.json")), &env)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn prune_json_dir(dir: &Path, keep: &std::collections::HashSet<String>) -> Result<(), String> {
    if !dir.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        let stem = name.strip_suffix(".json").unwrap_or(&name).to_string();
        if !keep.contains(&stem) {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

pub fn checkin_tombstone_id(task_id: &str, day: &str) -> String {
    format!("{task_id}\u{1f}{day}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_db;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn category_envelope_canonical_json() {
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: 1790612199963,
            deleted: false,
            data: Some(SyncCategory {
                id: "f0aa00b0-0099-4a8a-933c-ea0910f36485".into(),
                name: "Note".into(),
                color: "#475569".into(),
                created_at: 1790612199963,
                updated_at: 1790612199963,
            }),
        };
        let raw = serde_json::to_string(&env).unwrap();
        assert!(
            raw.starts_with("{\"v\":1,\"updated_at\":1790612199963,\"deleted\":false,\"data\":"),
            "unexpected key order: {raw}"
        );
        let back: SyncEnvelope<SyncCategory> = serde_json::from_str(&raw).unwrap();
        assert_eq!(back.data.as_ref().unwrap().name, "Note");
    }

    #[test]
    fn export_import_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "abyss-sync-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("abyss.db");
        let conn = open_db(&db_path).expect("open");
        conn.execute(
            "INSERT INTO tasks (id, title, notes, status, priority, sort_order, created_at, updated_at)
             VALUES ('t1', 'Hi', '', 'todo', 'medium', 0, 100, 200)",
            [],
        )
        .unwrap();
        export_logical(&conn, &dir).expect("export");
        conn.execute("DELETE FROM tasks", []).unwrap();
        import_logical(&conn, &dir).expect("import");
        let title: String = conn
            .query_row("SELECT title FROM tasks WHERE id = 't1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "Hi");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_recurrence_does_not_wipe_local_template() {
        let dir = std::env::temp_dir().join(format!(
            "abyss-sync-recurrence-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("sync/tasks")).unwrap();
        let conn = open_db(&dir.join("abyss.db")).expect("open");
        let recurrence =
            r#"{"kind":"weekly","since":"2026-10-08","weekday":4}"#;
        conn.execute(
            "INSERT INTO tasks (id, title, notes, status, priority, sort_order, created_at, updated_at, recurrence)
             VALUES ('tmpl', '周报', '', 'todo', 'high', 0, 100, 200, ?1)",
            [recurrence],
        )
        .unwrap();
        // Old sync payloads omit the later-added recurrence fields entirely.
        std::fs::write(
            dir.join("sync/VERSION"),
            format!("{SYNC_FORMAT_VERSION}\n"),
        )
        .unwrap();
        std::fs::write(
            dir.join("sync/tasks/tmpl.json"),
            r#"{"v":1,"updated_at":200,"deleted":false,"data":{"id":"tmpl","title":"周报","notes":"","status":"todo","priority":"high","sortOrder":0,"parentId":null,"categoryId":null,"estimatePomodoros":0,"dueAt":null,"startAt":null,"completedAt":null,"createdAt":100,"updatedAt":200}}"#,
        )
        .unwrap();
        import_logical(&conn, &dir).expect("import");
        let kept: Option<String> = conn
            .query_row(
                "SELECT recurrence FROM tasks WHERE id = 'tmpl'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(kept.as_deref(), Some(recurrence));

        // Same timestamp with a complete remote file fills a missing local field.
        conn.execute("UPDATE tasks SET recurrence = NULL WHERE id = 'tmpl'", [])
            .unwrap();
        let fill = serde_json::json!({
            "v": 1,
            "updated_at": 200,
            "deleted": false,
            "data": {
                "id": "tmpl",
                "title": "周报",
                "notes": "",
                "status": "todo",
                "priority": "high",
                "sortOrder": 0,
                "parentId": null,
                "categoryId": null,
                "estimatePomodoros": 0,
                "dueAt": null,
                "startAt": null,
                "completedAt": null,
                "createdAt": 100,
                "updatedAt": 200,
                "recurrence": recurrence,
            }
        });
        std::fs::write(
            dir.join("sync/tasks/tmpl.json"),
            serde_json::to_string(&fill).unwrap(),
        )
        .unwrap();
        import_logical(&conn, &dir).expect("import fill");
        let filled: Option<String> = conn
            .query_row(
                "SELECT recurrence FROM tasks WHERE id = 'tmpl'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(filled.as_deref(), Some(recurrence));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn newer_task_drops_stale_delete() {
        let dir = std::env::temp_dir().join(format!(
            "abyss-sync-tomb-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db(&dir.join("abyss.db")).expect("open");
        conn.execute(
            "INSERT INTO tasks (id, title, notes, status, priority, sort_order, created_at, updated_at, completed_at)
             VALUES ('t-done', '审计', '', 'done', 'high', 0, 100, 300, 300)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sync_tombstones (kind, entity_id, updated_at) VALUES ('task', 't-done', 200)",
            [],
        )
        .unwrap();
        export_logical(&conn, &dir).expect("export");
        let raw = std::fs::read_to_string(dir.join("sync/tasks/t-done.json")).unwrap();
        let env: SyncEnvelope<SyncTask> = serde_json::from_str(&raw).unwrap();
        assert!(!env.deleted);
        assert_eq!(env.data.unwrap().status, "done");
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_tombstones WHERE entity_id = 't-done'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn import_task_with_category_does_not_fk_fail() {
        let dir = std::env::temp_dir().join(format!(
            "abyss-sync-cat-before-task-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("sync/categories")).unwrap();
        std::fs::create_dir_all(dir.join("sync/tasks")).unwrap();
        std::fs::write(dir.join("sync/VERSION"), "1\n").unwrap();
        let cat = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: 100,
            deleted: false,
            data: Some(SyncCategory {
                id: "c1".into(),
                name: "Work".into(),
                color: "#112233".into(),
                created_at: 50,
                updated_at: 100,
            }),
        };
        write_json(&dir.join("sync/categories/c1.json"), &cat).unwrap();
        let task = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: 200,
            deleted: false,
            data: Some(SyncTask {
                id: "t1".into(),
                title: "Has category".into(),
                notes: String::new(),
                status: "todo".into(),
                priority: "medium".into(),
                sort_order: 0,
                parent_id: None,
                category_id: Some("c1".into()),
                estimate_pomodoros: 0,
                due_at: None,
                start_at: None,
                completed_at: None,
                created_at: 150,
                updated_at: 200,
                recurrence: FieldUpdate::Absent,
                recurrence_source_id: FieldUpdate::Absent,
                recurrence_occurrence: FieldUpdate::Absent,
                checkin_weekdays: FieldUpdate::Absent,
                deleted_at: FieldUpdate::Absent,
            }),
        };
        write_json(&dir.join("sync/tasks/t1.json"), &task).unwrap();
        let conn = open_db(&dir.join("abyss.db")).expect("open");
        import_logical(&conn, &dir).expect("import must not FK-fail");
        let cat_id: String = conn
            .query_row("SELECT category_id FROM tasks WHERE id = 't1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(cat_id, "c1");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pomodoro_for_missing_task_is_skipped() {
        let dir = std::env::temp_dir().join(format!(
            "abyss-sync-orphan-pomo-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("sync/pomodoro_sessions")).unwrap();
        std::fs::write(dir.join("sync/VERSION"), "1\n").unwrap();
        let conn = open_db(&dir.join("abyss.db")).expect("open");
        let env = SyncEnvelope {
            v: SYNC_FORMAT_VERSION,
            updated_at: 100,
            deleted: false,
            data: Some(SyncPomodoroSession {
                id: "p1".into(),
                task_id: "missing-task".into(),
                kind: "focus".into(),
                planned_seconds: 1500,
                started_at: 100,
                ended_at: 200,
                completed: true,
                credit: 1.0,
                share: None,
            }),
        };
        write_json(
            &dir.join("sync/pomodoro_sessions/p1.json"),
            &env,
        )
        .unwrap();
        import_logical(&conn, &dir).expect("import must not fail on orphan pomodoro");
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM pomodoro_sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pomodoro_share_round_trips_and_older_files_still_import() {
        let source_dir = std::env::temp_dir().join(format!(
            "abyss-sync-share-src-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&source_dir).unwrap();
        let source = open_db(&source_dir.join("abyss.db")).expect("open source");
        source
            .execute_batch(
                "INSERT INTO tasks (id, title, notes, status, priority, sort_order, created_at, updated_at)
                 VALUES ('t1', 'Task', '', 'todo', 'medium', 0, 1, 1);
                 INSERT INTO pomodoro_sessions
                   (id, task_id, kind, planned_seconds, started_at, ended_at, completed, credit, share)
                 VALUES ('shared', 't1', 'focus', 1500, 100, 200, 1, 1.0, 0.5),
                        ('legacy', 't1', 'focus', 1500, 300, 400, 1, 0.4, NULL);",
            )
            .unwrap();
        export_logical(&source, &source_dir).expect("export");
        let legacy_json =
            std::fs::read_to_string(source_dir.join("sync/pomodoro_sessions/legacy.json")).unwrap();
        assert!(!legacy_json.contains("share"), "{legacy_json}");

        let target = open_db(&source_dir.join("copy.db")).expect("open target");
        import_logical(&target, &source_dir).expect("import");
        let shared: Option<f64> = target
            .query_row("SELECT share FROM pomodoro_sessions WHERE id = 'shared'", [], |r| r.get(0))
            .unwrap();
        let legacy: Option<f64> = target
            .query_row("SELECT share FROM pomodoro_sessions WHERE id = 'legacy'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(shared, Some(0.5));
        assert_eq!(legacy, None);
        let _ = std::fs::remove_dir_all(source_dir);
    }

    #[test]
    fn soft_deleted_template_exports_as_deleted_and_stays_restorable() {
        let dir = std::env::temp_dir().join(format!(
            "abyss-sync-soft-delete-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db(&dir.join("abyss.db")).expect("open");
        let recurrence = r#"{"kind":"weekly","since":"2026-10-08","weekday":4}"#;
        conn.execute(
            "INSERT INTO tasks (id, title, notes, status, priority, sort_order, created_at, updated_at, recurrence, deleted_at)
             VALUES ('tmpl', '填写周报', '', 'todo', 'high', 0, 100, 300, ?1, 250)",
            [recurrence],
        )
        .unwrap();
        export_logical(&conn, &dir).expect("export");
        let raw = std::fs::read_to_string(dir.join("sync/tasks/tmpl.json")).unwrap();
        assert!(raw.contains("\"deleted\":false"), "{raw}");
        assert!(raw.contains("\"deletedAt\":250"), "{raw}");
        assert!(raw.contains("weekly"), "{raw}");

        let other = dir.join("other.db");
        let conn2 = open_db(&other).expect("open");
        import_logical(&conn2, &dir).expect("import");
        let deleted_at: Option<i64> = conn2
            .query_row("SELECT deleted_at FROM tasks WHERE id = 'tmpl'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(deleted_at, Some(250));
        let kept: Option<String> = conn2
            .query_row("SELECT recurrence FROM tasks WHERE id = 'tmpl'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept.as_deref(), Some(recurrence));

        let soft = raw.replace("\"deleted\":false", "\"deleted\":true");
        std::fs::write(dir.join("sync/tasks/tmpl.json"), soft.replace("\"updated_at\":300", "\"updated_at\":350")).unwrap();
        import_logical(&conn2, &dir).expect("soft delete payload");
        let still: Option<i64> = conn2
            .query_row("SELECT deleted_at FROM tasks WHERE id = 'tmpl'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(still, Some(250));

        std::fs::write(
            dir.join("sync/tasks/tmpl.json"),
            r#"{"v":1,"updated_at":400,"deleted":true,"data":null}"#,
        )
        .unwrap();
        import_logical(&conn2, &dir).expect("purge");
        let gone: i64 = conn2
            .query_row(
                "SELECT COUNT(*) FROM tasks WHERE id = 'tmpl'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(gone, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

}
