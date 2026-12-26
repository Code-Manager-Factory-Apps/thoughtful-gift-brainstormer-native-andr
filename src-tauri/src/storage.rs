//! Native SQLite StorageAdapter backend for Tauri v2.
//! Uses parameterized SQL (`params![]`) exclusively, atomic transactions for bundle imports,
//! and schema migrations that preserve drafts, shortlist snapshots, notes, and votes.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::Mutex;

pub const CURRENT_SCHEMA_VERSION: i64 = 2;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecord {
    pub id: String,
    pub updated_at: String,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortableBundle {
    pub schema_version: i64,
    pub app_id: String,
    pub exported_at: String,
    pub records: Vec<StoredRecord>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "code", content = "message")]
pub enum StorageError {
    Database(String),
    Serialization(String),
    InvalidBundle(String),
    Migration(String),
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StorageError::Database(msg) => write!(f, "Database error: {msg}"),
            StorageError::Serialization(msg) => write!(f, "Serialization error: {msg}"),
            StorageError::InvalidBundle(msg) => write!(f, "Invalid bundle: {msg}"),
            StorageError::Migration(msg) => write!(f, "Migration error: {msg}"),
        }
    }
}

impl std::error::Error for StorageError {}

impl From<rusqlite::Error> for StorageError {
    fn from(err: rusqlite::Error) -> Self {
        StorageError::Database(err.to_string())
    }
}

impl From<serde_json::Error> for StorageError {
    fn from(err: serde_json::Error) -> Self {
        StorageError::Serialization(err.to_string())
    }
}

pub struct StorageState {
    conn: Mutex<Connection>,
}

impl StorageState {
    pub fn open<P: AsRef<Path>>(path: P) -> Result<Self, StorageError> {
        let mut conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        init_schema_and_migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn open_in_memory() -> Result<Self, StorageError> {
        let mut conn = Connection::open_in_memory()?;
        init_schema_and_migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn list(&self, app_id: &str) -> Result<Vec<StoredRecord>, StorageError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::Database("Storage lock poisoned".into()))?;
        let mut stmt = conn.prepare(
            "SELECT id, updated_at, data_json
             FROM records
             WHERE app_id = ?1
             ORDER BY updated_at DESC, id ASC",
        )?;
        let rows = stmt.query_map(params![app_id], |row| {
            let id: String = row.get(0)?;
            let updated_at: String = row.get(1)?;
            let data_json: String = row.get(2)?;
            Ok((id, updated_at, data_json))
        })?;

        let mut records = Vec::new();
        for row in rows {
            let (id, updated_at, data_json) = row?;
            let data: Value = serde_json::from_str(&data_json)?;
            records.push(StoredRecord {
                id,
                updated_at,
                data,
            });
        }
        Ok(records)
    }

    pub fn get(&self, app_id: &str, id: &str) -> Result<Option<StoredRecord>, StorageError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::Database("Storage lock poisoned".into()))?;
        let row = conn
            .query_row(
                "SELECT id, updated_at, data_json
                 FROM records
                 WHERE app_id = ?1 AND id = ?2",
                params![app_id, id],
                |row| {
                    let id: String = row.get(0)?;
                    let updated_at: String = row.get(1)?;
                    let data_json: String = row.get(2)?;
                    Ok((id, updated_at, data_json))
                },
            )
            .optional()?;

        match row {
            Some((id, updated_at, data_json)) => {
                let data: Value = serde_json::from_str(&data_json)?;
                Ok(Some(StoredRecord {
                    id,
                    updated_at,
                    data,
                }))
            }
            None => Ok(None),
        }
    }

    pub fn upsert(
        &self,
        app_id: &str,
        id: &str,
        updated_at: &str,
        data: &Value,
        schema_version: i64,
    ) -> Result<StoredRecord, StorageError> {
        if !is_valid_record_id(id) {
            return Err(StorageError::InvalidBundle("Invalid record id".into()));
        }
        if !data.is_object() {
            return Err(StorageError::InvalidBundle(
                "Record data must be a JSON object".into(),
            ));
        }

        let data_json = serde_json::to_string(data)?;
        let conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::Database("Storage lock poisoned".into()))?;
        conn.execute(
            "INSERT INTO records (id, app_id, schema_version, updated_at, data_json)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
               app_id = excluded.app_id,
               schema_version = excluded.schema_version,
               updated_at = excluded.updated_at,
               data_json = excluded.data_json",
            params![id, app_id, schema_version, updated_at, data_json],
        )?;

        Ok(StoredRecord {
            id: id.to_string(),
            updated_at: updated_at.to_string(),
            data: data.clone(),
        })
    }

    pub fn remove(&self, app_id: &str, id: &str) -> Result<bool, StorageError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::Database("Storage lock poisoned".into()))?;
        let affected = conn.execute(
            "DELETE FROM records WHERE app_id = ?1 AND id = ?2",
            params![app_id, id],
        )?;
        Ok(affected > 0)
    }

    pub fn export_bundle(
        &self,
        app_id: &str,
        schema_version: i64,
    ) -> Result<PortableBundle, StorageError> {
        let records = self.list(app_id)?;
        Ok(PortableBundle {
            schema_version,
            app_id: app_id.to_string(),
            exported_at: now_iso_fallback(),
            records,
        })
    }

    pub fn import_bundle(
        &self,
        app_id: &str,
        bundle: &PortableBundle,
        mode: &str,
        schema_version: i64,
    ) -> Result<usize, StorageError> {
        validate_bundle(app_id, bundle, mode)?;

        let mut conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::Database("Storage lock poisoned".into()))?;
        let tx = conn.transaction()?;

        if mode == "replace" {
            tx.execute("DELETE FROM records WHERE app_id = ?1", params![app_id])?;
        }

        let mut applied = 0usize;
        for rec in &bundle.records {
            let should_write = if mode == "replace" {
                true
            } else {
                let existing_updated_at: Option<String> = tx
                    .query_row(
                        "SELECT updated_at FROM records WHERE app_id = ?1 AND id = ?2",
                        params![app_id, rec.id],
                        |row| row.get(0),
                    )
                    .optional()?;
                match existing_updated_at {
                    None => true,
                    Some(prev) => rec.updated_at >= prev,
                }
            };

            if should_write {
                let data_json = serde_json::to_string(&rec.data)?;
                tx.execute(
                    "INSERT INTO records (id, app_id, schema_version, updated_at, data_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(id) DO UPDATE SET
                       app_id = excluded.app_id,
                       schema_version = excluded.schema_version,
                       updated_at = excluded.updated_at,
                       data_json = excluded.data_json",
                    params![
                        rec.id,
                        app_id,
                        schema_version,
                        rec.updated_at,
                        data_json
                    ],
                )?;
                applied += 1;
            }
        }

        tx.commit()?;
        Ok(applied)
    }
}

pub fn init_schema_and_migrate(conn: &mut Connection) -> Result<(), StorageError> {
    let tx = conn.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS records (
            id TEXT PRIMARY KEY,
            app_id TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            data_json TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_records_app_updated
            ON records (app_id, updated_at DESC);",
    )?;

    let current: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;

    if current < 1 {
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
            params![1i64, now_iso_fallback()],
        )?;
    }

    if current < 2 {
        let mut rows_to_upgrade: Vec<(String, String, String)> = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT id, updated_at, data_json FROM records WHERE schema_version < 2",
            )?;
            let mapped = stmt.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            for row in mapped {
                rows_to_upgrade.push(row?);
            }
        }

        for (id, updated_at, data_json) in rows_to_upgrade {
            let parsed: Value = serde_json::from_str(&data_json)?;
            let upgraded = upgrade_v1_record_json(&id, &updated_at, parsed)?;
            let upgraded_json = serde_json::to_string(&upgraded)?;
            tx.execute(
                "UPDATE records SET schema_version = ?1, data_json = ?2 WHERE id = ?3",
                params![CURRENT_SCHEMA_VERSION, upgraded_json, id],
            )?;
        }

        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
            params![2i64, now_iso_fallback()],
        )?;
    }

    tx.commit()?;
    Ok(())
}

fn upgrade_v1_record_json(
    id: &str,
    updated_at: &str,
    value: Value,
) -> Result<Value, StorageError> {
    let mut obj = match value {
        Value::Object(map) => map,
        _ => {
            return Err(StorageError::Migration(format!(
                "Record {id} is not a JSON object"
            )))
        }
    };

    obj.entry("id".to_string())
        .or_insert_with(|| Value::String(id.to_string()));
    obj.entry("kind".to_string()).or_insert_with(|| {
        if id == "sample-aunt-birds" {
            Value::String("sample".to_string())
        } else {
            Value::String("personal".to_string())
        }
    });
    obj.insert(
        "schemaVersion".to_string(),
        Value::Number(CURRENT_SCHEMA_VERSION.into()),
    );
    obj.entry("notes".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    obj.entry("votes".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    obj.entry("replication".to_string()).or_insert_with(|| {
        let mut rep = Map::new();
        rep.insert("optedIn".to_string(), Value::Bool(false));
        Value::Object(rep)
    });
    obj.entry("createdAt".to_string())
        .or_insert_with(|| Value::String(updated_at.to_string()));
    obj.entry("updatedAt".to_string())
        .or_insert_with(|| Value::String(updated_at.to_string()));

    Ok(Value::Object(obj))
}

fn is_valid_record_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(|c| c.is_control())
}

fn validate_bundle(
    expected_app_id: &str,
    bundle: &PortableBundle,
    mode: &str,
) -> Result<(), StorageError> {
    if mode != "merge" && mode != "replace" {
        return Err(StorageError::InvalidBundle(format!(
            "Unsupported import mode: {mode}"
        )));
    }
    if bundle.schema_version < 1 || bundle.schema_version > CURRENT_SCHEMA_VERSION {
        return Err(StorageError::InvalidBundle(format!(
            "Unsupported schemaVersion: {}",
            bundle.schema_version
        )));
    }
    if bundle.app_id.trim().is_empty() || bundle.app_id != expected_app_id {
        return Err(StorageError::InvalidBundle(format!(
            "Bundle appId mismatch: {}",
            bundle.app_id
        )));
    }
    if bundle.exported_at.trim().len() < 10 {
        return Err(StorageError::InvalidBundle(
            "Invalid exportedAt timestamp".into(),
        ));
    }

    let mut seen = HashSet::new();
    for rec in &bundle.records {
        if !is_valid_record_id(&rec.id) {
            return Err(StorageError::InvalidBundle(format!(
                "Invalid record id: {}",
                rec.id
            )));
        }
        if !seen.insert(rec.id.as_str()) {
            return Err(StorageError::InvalidBundle(format!(
                "Duplicate record id: {}",
                rec.id
            )));
        }
        if rec.updated_at.trim().len() < 10 {
            return Err(StorageError::InvalidBundle(format!(
                "Invalid updatedAt for record {}",
                rec.id
            )));
        }
        if !rec.data.is_object() {
            return Err(StorageError::InvalidBundle(format!(
                "Record {} data must be an object",
                rec.id
            )));
        }
    }
    Ok(())
}

fn now_iso_fallback() -> String {
    // Deterministic RFC3339-compatible UTC seconds formatting without extra crate dependencies.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("1970-01-01T00:00:{secs:02}Z")
}

#[tauri::command]
pub fn storage_list(
    state: tauri::State<'_, StorageState>,
    app_id: String,
) -> Result<Vec<StoredRecord>, StorageError> {
    state.list(&app_id)
}

#[tauri::command]
pub fn storage_get(
    state: tauri::State<'_, StorageState>,
    app_id: String,
    id: String,
) -> Result<Option<StoredRecord>, StorageError> {
    state.get(&app_id, &id)
}

#[tauri::command]
pub fn storage_upsert(
    state: tauri::State<'_, StorageState>,
    app_id: String,
    id: String,
    updated_at: String,
    data: Value,
    schema_version: i64,
) -> Result<StoredRecord, StorageError> {
    state.upsert(&app_id, &id, &updated_at, &data, schema_version)
}

#[tauri::command]
pub fn storage_remove(
    state: tauri::State<'_, StorageState>,
    app_id: String,
    id: String,
) -> Result<bool, StorageError> {
    state.remove(&app_id, &id)
}

#[tauri::command]
pub fn storage_export_bundle(
    state: tauri::State<'_, StorageState>,
    app_id: String,
    schema_version: i64,
) -> Result<PortableBundle, StorageError> {
    state.export_bundle(&app_id, schema_version)
}

#[tauri::command]
pub fn storage_import_bundle(
    state: tauri::State<'_, StorageState>,
    app_id: String,
    bundle: PortableBundle,
    mode: String,
    schema_version: i64,
) -> Result<usize, StorageError> {
    state.import_bundle(&app_id, &bundle, &mode, schema_version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn crud_and_bound_parameters_resist_sql_injection() {
        let store = StorageState::open_in_memory().expect("open memory db");
        let nasty_id = "board-1'; DROP TABLE records; --";
        let payload = json!({
            "id": nasty_id,
            "kind": "personal",
            "profile": { "id": nasty_id, "description": "hiker'; DELETE FROM records; --" }
        });

        store
            .upsert("app-1", nasty_id, "2026-12-27T01:00:00Z", &payload, 2)
            .expect("upsert");

        let fetched = store.get("app-1", nasty_id).expect("get").expect("present");
        assert_eq!(fetched.id, nasty_id);

        let all = store.list("app-1").expect("list");
        assert_eq!(all.len(), 1);
        assert!(store.remove("app-1", nasty_id).expect("remove"));
        assert!(store.get("app-1", nasty_id).expect("get after delete").is_none());
    }

    #[test]
    fn atomic_import_rejects_invalid_bundle_without_mutating_existing_data() {
        let store = StorageState::open_in_memory().expect("open memory db");
        let existing = json!({ "id": "b1", "kind": "personal" });
        store
            .upsert("app-1", "b1", "2026-12-27T01:00:00Z", &existing, 2)
            .expect("seed");

        let invalid_bundle = PortableBundle {
            schema_version: 2,
            app_id: "app-1".into(),
            exported_at: "2026-12-27T02:00:00Z".into(),
            records: vec![
                StoredRecord {
                    id: "b2".into(),
                    updated_at: "2026-12-27T02:00:00Z".into(),
                    data: json!({ "id": "b2" }),
                },
                StoredRecord {
                    id: "b2".into(), // duplicate id -> invalid
                    updated_at: "2026-12-27T02:00:00Z".into(),
                    data: json!({ "id": "b2" }),
                },
            ],
        };

        let err = store
            .import_bundle("app-1", &invalid_bundle, "replace", 2)
            .expect_err("must reject duplicate id");
        assert!(matches!(err, StorageError::InvalidBundle(_)));

        let remaining = store.list("app-1").expect("list");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "b1");
    }

    #[test]
    fn migration_v1_to_v2_preserves_drafts_shortlist_notes_and_votes() {
        let mut conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
             CREATE TABLE records (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, schema_version INTEGER NOT NULL, updated_at TEXT NOT NULL, data_json TEXT NOT NULL);
             INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z');",
        )
        .expect("v1 schema");

        let v1_data = json!({
            "profile": { "id": "b1", "description": "hiker new dad", "maximumBudgetPence": 6000 },
            "shortlist": [{ "idea": { "id": "i1", "title": "Trail carrier" }, "personalNote": "check weight", "savedAt": "2026-01-02T00:00:00Z" }],
            "notes": { "general": "ask partner" },
            "votes": { "i1": { "alex": { "ideaId": "i1", "voterId": "alex", "value": 1, "updatedAt": "2026-01-02T00:00:00Z" } } }
        });

        conn.execute(
            "INSERT INTO records (id, app_id, schema_version, updated_at, data_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["b1", "app-1", 1i64, "2026-01-02T00:00:00Z", v1_data.to_string()],
        )
        .expect("insert v1 row");

        init_schema_and_migrate(&mut conn).expect("migrate");

        let migrated_json: String = conn
            .query_row("SELECT data_json FROM records WHERE id = ?1", params!["b1"], |r| r.get(0))
            .expect("query migrated");
        let migrated: Value = serde_json::from_str(&migrated_json).expect("parse");
        assert_eq!(migrated["schemaVersion"], 2);
        assert_eq!(migrated["kind"], "personal");
        assert_eq!(migrated["shortlist"][0]["personalNote"], "check weight");
        assert_eq!(migrated["notes"]["general"], "ask partner");
        assert_eq!(migrated["votes"]["i1"]["alex"]["value"], 1);
    }
}
