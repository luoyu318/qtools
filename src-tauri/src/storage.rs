use crate::model::{Entry, Preferences};
use rusqlite::{params, Connection};
use std::{collections::HashMap, path::Path};

#[derive(Clone, Default)]
pub struct Usage {
    pub last_used: u64,
    pub count: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{builtin_tools, LaunchTarget};

    #[test]
    fn refresh_preserves_custom_entries_and_user_visibility() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let mut app = builtin_tools().remove(0);
        app.id = "app:example".into();
        app.kind = "app".into();
        app.source = "start-menu".into();
        app.target = LaunchTarget::Shell {
            path: "C:\\Example.lnk".into(),
        };
        db.replace_apps(&[app.clone()]).unwrap();
        let mut custom = app.clone();
        custom.id = "custom:example".into();
        custom.source = "custom".into();
        db.save_entry(&custom).unwrap();
        db.set_entry_state(&app.id, true, &["my-alias".into()])
            .unwrap();
        app.title = "Updated title".into();
        db.replace_apps(&[app.clone()]).unwrap();
        let mut entries = db.entries().unwrap();
        db.apply_states(&mut entries).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|item| item.id == custom.id));
        let refreshed = entries.iter().find(|item| item.id == app.id).unwrap();
        assert!(refreshed.hidden);
        assert_eq!(refreshed.title, "Updated title");
        assert!(refreshed.aliases.contains(&"my-alias".into()));
    }

    #[test]
    fn drafts_preferences_and_history_survive_reopening_and_history_clear_is_scoped() {
        let path = std::env::temp_dir().join(format!(
            "qtools-storage-test-{}-{}.db",
            std::process::id(),
            crate::model::now_millis()
        ));
        {
            let db = Database::open(&path).unwrap();
            let prefs = Preferences {
                theme: "dark".into(),
                ..Default::default()
            };
            db.save_preferences(&prefs).unwrap();
            db.save_draft("json", "{\"test\":true}").unwrap();
            db.record_use("tool:json").unwrap();
            db.record_use("tool:json").unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(db.preferences().theme, "dark");
            assert_eq!(db.usage().unwrap()["tool:json"].count, 2);
            db.clear_usage().unwrap();
            assert!(db.usage().unwrap().is_empty());
            assert_eq!(
                db.draft("json").unwrap().as_deref(),
                Some("{\"test\":true}")
            );
            assert_eq!(db.preferences().theme, "dark");
        }
        std::fs::remove_file(path).unwrap();
    }
}

pub struct Database {
    connection: Connection,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self, String> {
        let connection = Connection::open(path).map_err(|e| e.to_string())?;
        connection.execute_batch("PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, source TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS entry_state (id TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0, aliases TEXT NOT NULL DEFAULT '[]');
            CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, last_used INTEGER NOT NULL, count INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            PRAGMA user_version=1;").map_err(|e| e.to_string())?;
        Ok(Self { connection })
    }

    pub fn preferences(&self) -> Preferences {
        self.connection
            .query_row(
                "SELECT value FROM preferences WHERE key='general'",
                [],
                |row| row.get::<_, String>(0),
            )
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn save_preferences(&self, prefs: &Preferences) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT OR REPLACE INTO preferences VALUES ('general', ?1)",
                [serde_json::to_string(prefs).map_err(|e| e.to_string())?],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn entries(&self) -> Result<Vec<Entry>, String> {
        let mut statement = self
            .connection
            .prepare("SELECT value FROM entries")
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.map(|row| {
            let value = row.map_err(|e| e.to_string())?;
            serde_json::from_str(&value).map_err(|e| format!("索引缓存无法读取：{e}"))
        })
        .collect()
    }

    pub fn apply_states(&self, entries: &mut [Entry]) -> Result<(), String> {
        let mut statement = self
            .connection
            .prepare("SELECT id, hidden, aliases FROM entry_state")
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, bool>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut states = HashMap::new();
        for row in rows {
            let (id, hidden, aliases) = row.map_err(|e| e.to_string())?;
            states.insert(id, (hidden, aliases));
        }
        for entry in entries {
            if let Some((hidden, aliases)) = states.get(&entry.id) {
                entry.hidden = *hidden;
                entry
                    .aliases
                    .extend(serde_json::from_str::<Vec<String>>(aliases).unwrap_or_default());
                entry.aliases.sort();
                entry.aliases.dedup();
            }
        }
        Ok(())
    }

    pub fn replace_apps(&mut self, entries: &[Entry]) -> Result<(), String> {
        let transaction = self.connection.transaction().map_err(|e| e.to_string())?;
        transaction
            .execute("DELETE FROM entries WHERE source != 'custom'", [])
            .map_err(|e| e.to_string())?;
        for entry in entries {
            transaction
                .execute(
                    "INSERT OR REPLACE INTO entries VALUES (?1, ?2, ?3)",
                    params![
                        entry.id,
                        entry.source,
                        serde_json::to_string(entry).map_err(|e| e.to_string())?
                    ],
                )
                .map_err(|e| e.to_string())?;
        }
        transaction.commit().map_err(|e| e.to_string())
    }

    pub fn save_entry(&self, entry: &Entry) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT OR REPLACE INTO entries VALUES (?1, 'custom', ?2)",
                params![
                    entry.id,
                    serde_json::to_string(entry).map_err(|e| e.to_string())?
                ],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn delete_entry(&self, id: &str) -> Result<(), String> {
        self.connection
            .execute("DELETE FROM entries WHERE id=?1 AND source='custom'", [id])
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn set_entry_state(
        &self,
        id: &str,
        hidden: bool,
        aliases: &[String],
    ) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT OR REPLACE INTO entry_state VALUES (?1, ?2, ?3)",
                params![
                    id,
                    hidden,
                    serde_json::to_string(aliases).map_err(|e| e.to_string())?
                ],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn usage(&self) -> Result<HashMap<String, Usage>, String> {
        let mut statement = self
            .connection
            .prepare("SELECT id, last_used, count FROM usage")
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    Usage {
                        last_used: row.get(1)?,
                        count: row.get(2)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }

    pub fn record_use(&self, id: &str) -> Result<(), String> {
        self.connection.execute("INSERT INTO usage VALUES (?1, ?2, 1) ON CONFLICT(id) DO UPDATE SET last_used=excluded.last_used, count=count+1", params![id, crate::model::now_millis()])
            .map(|_| ()).map_err(|e| e.to_string())
    }

    pub fn clear_usage(&self) -> Result<(), String> {
        self.connection
            .execute("DELETE FROM usage", [])
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn draft(&self, id: &str) -> Result<Option<String>, String> {
        use rusqlite::OptionalExtension;
        self.connection
            .query_row("SELECT value FROM drafts WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn save_draft(&self, id: &str, value: &str) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT OR REPLACE INTO drafts VALUES (?1, ?2)",
                params![id, value],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
