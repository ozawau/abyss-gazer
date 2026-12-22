use crate::db::DbState;
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PomodoroSession {
    pub id: String,
    pub task_id: String,
    pub kind: String,
    pub planned_seconds: i64,
    pub started_at: i64,
    pub ended_at: i64,
    pub completed: bool,
    pub credit: f64,
    /// Part of the real pomodoro count. Equal to `credit` unless the pomodoro
    /// was shared by several tasks.
    pub share: f64,
}

/// SQL for a row's part of the real pomodoro count (older rows have no share).
const SHARE_SQL: &str = "COALESCE(share, credit)";

#[derive(Debug, Deserialize)]
pub struct RecordSessionInput {
    pub task_id: String,
    pub kind: String,
    pub planned_seconds: i64,
    pub started_at: i64,
    pub ended_at: i64,
    pub completed: bool,
    /// Share of one pomodoro, from 0 to 1. Omitted sessions count as 1 when completed.
    pub credit: Option<f64>,
    /// Part of the real pomodoro count, from 0 to 1. Omitted means the same as `credit`.
    pub share: Option<f64>,
}

#[tauri::command]
pub fn record_pomodoro_session(
    db: State<'_, DbState>,
    input: RecordSessionInput,
) -> Result<PomodoroSession, String> {
    if input.kind != "focus" && input.kind != "break" {
        return Err("Invalid session kind".into());
    }
    if input.planned_seconds <= 0 {
        return Err("planned_seconds must be positive".into());
    }
    let credit = match input.credit {
        Some(value) => {
            if !value.is_finite() || value < 0.0 || value > 1.0 {
                return Err("credit must be between 0 and 1".into());
            }
            (value * 10.0).round() / 10.0
        }
        None => {
            if input.completed {
                1.0
            } else {
                0.0
            }
        }
    };
    let share = match input.share {
        Some(value) => {
            if !value.is_finite() || value < 0.0 || value > 1.0 {
                return Err("share must be between 0 and 1".into());
            }
            (value * 1_000_000.0).round() / 1_000_000.0
        }
        None => credit,
    };

    let conn = db.conn.lock().map_err(|e| e.to_string())?;

    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE id = ?1)",
            [&input.task_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err("Task not found".into());
    }

    let session = PomodoroSession {
        id: Uuid::new_v4().to_string(),
        task_id: input.task_id,
        kind: input.kind,
        planned_seconds: input.planned_seconds,
        started_at: input.started_at,
        ended_at: input.ended_at,
        completed: input.completed,
        credit,
        share,
    };

    conn.execute(
        "INSERT INTO pomodoro_sessions
         (id, task_id, kind, planned_seconds, started_at, ended_at, completed, credit, share)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        rusqlite::params![
            session.id,
            session.task_id,
            session.kind,
            session.planned_seconds,
            session.started_at,
            session.ended_at,
            if session.completed { 1 } else { 0 },
            session.credit,
            session.share
        ],
    )
    .map_err(|e| e.to_string())?;

    Ok(session)
}

#[tauri::command]
pub fn count_today_focus_sessions(
    db: State<'_, DbState>,
    task_id: String,
) -> Result<i64, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;

    // Start of local calendar day as unix ms — approximate via UTC midnight offset
    // by using JS-side day bounds would be better; here we use local midnight via chrono-less math.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    // Offset from UTC to local is not available without chrono; accept UTC day boundary
    // for MVP and document. Better: pass day_start_ms from frontend.
    let day_ms: i64 = 86_400_000;
    let day_start = now - (now % day_ms);

    conn.query_row(
        "SELECT COUNT(*) FROM pomodoro_sessions
         WHERE task_id = ?1
           AND kind = 'focus'
           AND completed = 1
           AND started_at >= ?2",
        rusqlite::params![task_id, day_start],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn count_focus_sessions_since(
    db: State<'_, DbState>,
    task_id: String,
    since_ms: i64,
) -> Result<f64, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT CAST(COALESCE(SUM(credit), 0) AS REAL) FROM pomodoro_sessions
         WHERE task_id = ?1
           AND kind = 'focus'
           AND completed = 1
           AND started_at >= ?2",
        rusqlite::params![task_id, since_ms],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

/// Real pomodoros since `since_ms`: a pomodoro shared by several tasks counts once.
#[tauri::command]
pub fn count_focus_sessions_total_since(
    db: State<'_, DbState>,
    since_ms: i64,
) -> Result<f64, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    total_focus_since(&conn, since_ms).map_err(|e| e.to_string())
}

fn total_focus_since(conn: &rusqlite::Connection, since_ms: i64) -> rusqlite::Result<f64> {
    conn.query_row(
        &format!(
            "SELECT CAST(COALESCE(SUM({SHARE_SQL}), 0) AS REAL) FROM pomodoro_sessions
             WHERE kind = 'focus'
               AND completed = 1
               AND started_at >= ?1"
        ),
        [since_ms],
        |row| row.get(0),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FocusCountRow {
    pub task_id: String,
    /// Pomodoros the task earned.
    pub count: f64,
    /// The task's part of the real pomodoro count.
    pub share: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FirstFocusStart {
    pub task_id: String,
    pub started_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LastFocusEnd {
    pub task_id: String,
    pub ended_at: i64,
}

#[tauri::command]
pub fn list_last_completed_focus_ends(
    db: State<'_, DbState>,
) -> Result<Vec<LastFocusEnd>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT task_id, MAX(ended_at)
             FROM pomodoro_sessions
             WHERE kind = 'focus'
               AND completed = 1
             GROUP BY task_id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(LastFocusEnd {
                task_id: row.get(0)?,
                ended_at: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.map(|row| row.map_err(|e| e.to_string())).collect()
}

#[tauri::command]
pub fn list_first_completed_focus_starts(
    db: State<'_, DbState>,
) -> Result<Vec<FirstFocusStart>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT task_id, MIN(started_at)
             FROM pomodoro_sessions
             WHERE kind = 'focus'
               AND completed = 1
             GROUP BY task_id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FirstFocusStart {
                task_id: row.get(0)?,
                started_at: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.map(|row| row.map_err(|e| e.to_string())).collect()
}

#[tauri::command]
pub fn list_pomodoro_sessions_in_range(
    db: State<'_, DbState>,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<PomodoroSession>, String> {
    if end_ms <= start_ms {
        return Err("end_ms must be after start_ms".into());
    }
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            &format!(
                "SELECT id, task_id, kind, planned_seconds, started_at, ended_at, completed, credit,
                        {SHARE_SQL}
                 FROM pomodoro_sessions
                 WHERE kind = 'focus'
                   AND completed = 1
                   AND started_at < ?2
                   AND ended_at > ?1
                 ORDER BY started_at ASC"
            ),
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![start_ms, end_ms], |row| {
            Ok(PomodoroSession {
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
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub fn list_focus_counts_since(
    db: State<'_, DbState>,
    since_ms: i64,
) -> Result<Vec<FocusCountRow>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    focus_counts_since(&conn, since_ms).map_err(|e| e.to_string())
}

fn focus_counts_since(
    conn: &rusqlite::Connection,
    since_ms: i64,
) -> rusqlite::Result<Vec<FocusCountRow>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT task_id,
                CAST(COALESCE(SUM(credit), 0) AS REAL) AS cnt,
                CAST(COALESCE(SUM({SHARE_SQL}), 0) AS REAL) AS share
         FROM pomodoro_sessions
         WHERE kind = 'focus'
           AND completed = 1
           AND started_at >= ?1
         GROUP BY task_id"
    ))?;
    let rows = stmt.query_map([since_ms], |row| {
        Ok(FocusCountRow {
            task_id: row.get(0)?,
            count: row.get(1)?,
            share: row.get(2)?,
        })
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::{focus_counts_since, total_focus_since};
    use crate::db::open_db;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn shared_pomodoros_count_once_but_credit_every_task() {
        let path = std::env::temp_dir().join(format!(
            "abyss-gazer-share-{}.db",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let conn = open_db(&path).expect("open");
        conn.execute_batch(
            "INSERT INTO tasks (id, title, notes, status, priority, sort_order, created_at, updated_at)
             VALUES ('a', 'A', '', 'todo', 'medium', 0, 1, 1),
                    ('b', 'B', '', 'todo', 'medium', 1, 1, 1);
             INSERT INTO pomodoro_sessions
               (id, task_id, kind, planned_seconds, started_at, ended_at, completed, credit, share)
             VALUES
               ('shared-a', 'a', 'focus', 1500, 100, 200, 1, 1.0, 0.5),
               ('shared-b', 'b', 'focus', 1500, 100, 200, 1, 1.0, 0.5),
               ('solo-a', 'a', 'focus', 1500, 300, 400, 1, 0.4, NULL),
               ('skipped', 'b', 'focus', 1500, 500, 600, 0, 0, 0);",
        )
        .expect("rows");

        let total = total_focus_since(&conn, 0).expect("total");
        assert!((total - 1.4).abs() < 1e-9, "total {total}");

        let mut counts = focus_counts_since(&conn, 0).expect("counts");
        counts.sort_by(|x, y| x.task_id.cmp(&y.task_id));
        assert_eq!(counts.len(), 2);
        assert!((counts[0].count - 1.4).abs() < 1e-9);
        assert!((counts[0].share - 0.9).abs() < 1e-9);
        assert!((counts[1].count - 1.0).abs() < 1e-9);
        assert!((counts[1].share - 0.5).abs() < 1e-9);
        let _ = std::fs::remove_file(path);
    }
}
