use crate::model::{Entry, Preferences, WindowSize};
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
    use crate::model::LaunchTarget;

    #[test]
    fn refresh_preserves_custom_entries_and_user_visibility() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let mut app = Entry {
            id: "app:example".into(),
            title: "Example".into(),
            subtitle: String::new(),
            kind: "app".into(),
            source: "start-menu".into(),
            target: LaunchTarget::Shell {
                path: "C:\\Example.lnk".into(),
            },
            icon: None,
            aliases: vec![],
            hidden: false,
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
    fn preferences_and_history_survive_reopening_and_history_clear_is_scoped() {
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
            db.record_use("app:example").unwrap();
            db.record_use("app:example").unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(db.preferences().theme, "dark");
            assert_eq!(db.usage().unwrap()["app:example"].count, 2);
            db.clear_usage().unwrap();
            assert!(db.usage().unwrap().is_empty());
            assert_eq!(db.preferences().theme, "dark");
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn window_sizes_are_kept_separate_and_survive_reopening() {
        let path = std::env::temp_dir().join(format!(
            "qtools-window-size-test-{}-{}.db",
            std::process::id(),
            crate::model::now_millis()
        ));
        let main = WindowSize {
            width: 720.0,
            height: 480.0,
        };
        let settings = WindowSize {
            width: 1120.0,
            height: 760.0,
        };
        let plugin = WindowSize {
            width: 1260.0,
            height: 820.0,
        };
        {
            let db = Database::open(&path).unwrap();
            db.save_window_size("main", main).unwrap();
            db.save_window_size("settings", settings).unwrap();
            db.save_plugin_window_size("dev.qtools.example", plugin)
                .unwrap();
            assert!(db.save_window_size("plugin-1", main).is_err());
            assert!(db
                .save_window_size("plugin:dev.qtools.other", main)
                .is_err());
            db.connection
                .execute(
                    "INSERT OR REPLACE INTO preferences (key, value) VALUES (?1, ?2)",
                    params![
                        "window-size:plugin:dev.qtools.legacy",
                        serde_json::to_string(&main).unwrap()
                    ],
                )
                .unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(db.window_size("main"), Some(main));
            assert_eq!(db.window_size("settings"), Some(settings));
            assert_eq!(db.plugin_window_size("dev.qtools.example"), Some(plugin));
            assert_eq!(db.plugin_window_size("dev.qtools.other"), None);
            assert_eq!(db.plugin_window_size("invalid"), None);
            assert_eq!(db.plugin_window_size("dev.qtools.legacy"), Some(main));
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_schema_migration_rolls_back_and_future_versions_are_rejected() {
        let path = std::env::temp_dir().join(format!(
            "qtools-migration-test-{}-{}.db",
            std::process::id(),
            crate::model::now_millis()
        ));
        {
            let mut connection = Connection::open(&path).unwrap();
            connection
                .execute_batch("PRAGMA journal_mode=WAL;")
                .unwrap();
            let broken_migration = &[
                "CREATE TABLE migration_probe (id INTEGER); INSERT INTO missing_table VALUES (1);",
            ];
            assert!(migrate_schema(&mut connection, broken_migration).is_err());
            let version: i64 = connection
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            let probe_table: i64 = connection
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='migration_probe'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(version, 0);
            assert_eq!(probe_table, 0);

            connection.execute_batch("PRAGMA user_version=99;").unwrap();
            assert!(migrate_schema(&mut connection, broken_migration).is_err());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn plugin_storage_is_namespaced_limited_and_removed_with_its_plugin() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        db.install_plugin("dev.example.one", "{}", "hash-one", &[])
            .unwrap();
        db.install_plugin("dev.example.two", "{}", "hash-two", &[])
            .unwrap();

        let value = "x".repeat(crate::plugin::MAX_STORAGE_BYTES - 1);
        db.plugin_storage_set("dev.example.one", "k", &value)
            .unwrap();
        assert_eq!(
            db.plugin_storage_get("dev.example.one", "k")
                .unwrap()
                .as_deref(),
            Some(value.as_str())
        );
        assert!(db
            .plugin_storage_get("dev.example.two", "k")
            .unwrap()
            .is_none());
        db.plugin_storage_set("dev.example.two", "k", &value)
            .unwrap();

        assert!(db
            .plugin_storage_set("dev.example.one", "k", &format!("{value}x"))
            .is_err());
        assert_eq!(
            db.plugin_storage_get("dev.example.one", "k")
                .unwrap()
                .as_deref(),
            Some(value.as_str())
        );

        db.remove_plugin("dev.example.one").unwrap();
        assert!(db
            .plugin_storage_get("dev.example.one", "k")
            .unwrap()
            .is_none());
        assert_eq!(
            db.plugin_storage_get("dev.example.two", "k")
                .unwrap()
                .as_deref(),
            Some(value.as_str())
        );
    }

    #[test]
    fn plugin_data_backups_restore_only_their_owner_and_are_removed_on_uninstall() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        db.install_plugin("dev.example.one", "{}", "hash", &[])
            .unwrap();
        db.install_plugin("dev.example.two", "{}", "hash", &[])
            .unwrap();
        db.plugin_storage_set("dev.example.one", "prefs", r#"{"format":"old"}"#)
            .unwrap();
        db.plugin_storage_set("dev.example.two", "private", r#""kept""#)
            .unwrap();
        let backup = db.backup_plugin_data("dev.example.one", "1.0.0").unwrap();
        db.plugin_storage_set("dev.example.one", "prefs", r#"{"format":"new"}"#)
            .unwrap();
        db.plugin_storage_set("dev.example.one", "extra", "true")
            .unwrap();
        assert!(db
            .restore_plugin_data_backup("dev.example.two", &backup)
            .is_err());
        db.restore_plugin_data_backup("dev.example.one", &backup)
            .unwrap();
        assert_eq!(
            db.plugin_storage_get("dev.example.one", "prefs")
                .unwrap()
                .as_deref(),
            Some(r#"{"format":"old"}"#)
        );
        assert!(db
            .plugin_storage_get("dev.example.one", "extra")
            .unwrap()
            .is_none());
        assert_eq!(
            db.plugin_storage_get("dev.example.two", "private")
                .unwrap()
                .as_deref(),
            Some(r#""kept""#)
        );
        assert_eq!(
            db.plugin_data_backups("dev.example.one").unwrap()[0].version,
            "1.0.0"
        );
        db.remove_plugin("dev.example.one").unwrap();
        assert!(db
            .plugin_data_backups("dev.example.one")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn plugin_update_preserves_configuration_and_disabled_state() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let id = "dev.example.update";
        db.install_plugin(id, "{}", "old-hash", &["storage".into()])
            .unwrap();
        db.plugin_storage_set(id, "settings", r#"{"theme":"dark","token":"saved"}"#)
            .unwrap();
        db.set_plugin_enabled(id, false).unwrap();
        db.install_plugin_data_policy(id, "{}", "new-hash", &["storage".into()], false)
            .unwrap();
        let row = db.plugin(id).unwrap().unwrap();
        assert!(!row.enabled);
        assert_eq!(row.package_hash, "new-hash");
        assert_eq!(row.permissions, r#"["storage"]"#);
        assert_eq!(
            db.plugin_storage_get(id, "settings").unwrap().as_deref(),
            Some(r#"{"theme":"dark","token":"saved"}"#)
        );
    }

    #[test]
    fn failed_data_reset_rolls_back_package_registration_and_keeps_old_data() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let id = "dev.example.reset";
        db.install_plugin(id, "{}", "old-hash", &[]).unwrap();
        db.plugin_storage_set(id, "key", "true").unwrap();
        db.connection.execute_batch("CREATE TRIGGER fail_reset BEFORE DELETE ON plugin_storage BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
        assert!(db
            .install_plugin_data_policy(id, "{}", "new-hash", &[], true)
            .is_err());
        assert_eq!(db.plugin(id).unwrap().unwrap().package_hash, "old-hash");
        assert_eq!(
            db.plugin_storage_get(id, "key").unwrap().as_deref(),
            Some("true")
        );
        db.install_plugin_data_policy(id, "{}", "new-hash", &[], false)
            .unwrap();
        assert_eq!(db.plugin(id).unwrap().unwrap().package_hash, "new-hash");
        assert!(db.plugin_has_data(id).unwrap());
    }
}

const DATABASE_MIGRATIONS: &[&str] = &["CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, source TEXT NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entry_state (id TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0, aliases TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, last_used INTEGER NOT NULL, count INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS plugins (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, package_hash TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, permissions TEXT NOT NULL DEFAULT '[]', installed_at INTEGER NOT NULL);
     CREATE TABLE IF NOT EXISTS plugin_storage (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(plugin_id, key));",
    "CREATE TABLE plugin_data_backups (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, version TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL);
     CREATE INDEX plugin_data_backups_plugin ON plugin_data_backups(plugin_id, created_at);"];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDataBackup {
    pub id: String,
    pub created_at: u64,
    pub version: String,
}

#[derive(Clone, Debug)]
pub struct PluginRow {
    pub id: String,
    pub manifest: String,
    pub package_hash: String,
    pub enabled: bool,
    pub permissions: String,
}

fn migrate_schema(connection: &mut Connection, migrations: &[&str]) -> Result<(), String> {
    let mut version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if version < 0 || version > migrations.len() as i64 {
        return Err(format!(
            "数据库版本 {version} 高于当前支持版本 {}",
            migrations.len()
        ));
    }

    while version < migrations.len() as i64 {
        let next_version = version + 1;
        let transaction = connection.transaction().map_err(|e| e.to_string())?;
        transaction
            .execute_batch(migrations[version as usize])
            .map_err(|e| format!("数据库迁移 {next_version} 失败：{e}"))?;
        transaction
            .execute_batch(&format!("PRAGMA user_version={next_version};"))
            .map_err(|e| e.to_string())?;
        transaction.commit().map_err(|e| e.to_string())?;
        version = next_version;
    }
    Ok(())
}

pub struct Database {
    connection: Connection,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut connection = Connection::open(path).map_err(|e| e.to_string())?;
        connection
            .execute_batch("PRAGMA journal_mode=WAL;")
            .map_err(|e| e.to_string())?;
        migrate_schema(&mut connection, DATABASE_MIGRATIONS)?;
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

    pub fn window_size(&self, label: &str) -> Option<WindowSize> {
        if !matches!(label, "main" | "settings") {
            return None;
        }
        self.read_window_size(&format!("window-size:{label}"))
    }

    pub fn plugin_window_size(&self, plugin_id: &str) -> Option<WindowSize> {
        if !crate::plugin::valid_plugin_id(plugin_id) {
            return None;
        }
        // Keep compatibility with the first implementation, which stored these
        // values under `window-size:plugin:<id>`.
        self.read_window_size(&format!("plugin-window-size:{plugin_id}"))
            .or_else(|| self.read_window_size(&format!("window-size:plugin:{plugin_id}")))
    }

    fn read_window_size(&self, key: &str) -> Option<WindowSize> {
        self.connection
            .query_row("SELECT value FROM preferences WHERE key=?1", [key], |row| {
                row.get::<_, String>(0)
            })
            .ok()
            .and_then(|value| serde_json::from_str::<WindowSize>(&value).ok())
            .filter(|size| {
                size.width.is_finite()
                    && size.height.is_finite()
                    && size.width >= 1.0
                    && size.height >= 1.0
            })
    }

    pub fn save_window_size(&self, label: &str, size: WindowSize) -> Result<(), String> {
        if !matches!(label, "main" | "settings") {
            return Err("窗口类型无效".into());
        }
        self.save_window_size_key(&format!("window-size:{label}"), size)
    }

    pub fn save_plugin_window_size(&self, plugin_id: &str, size: WindowSize) -> Result<(), String> {
        if !crate::plugin::valid_plugin_id(plugin_id) {
            return Err("插件 ID 无效".into());
        }
        self.save_window_size_key(&format!("plugin-window-size:{plugin_id}"), size)
    }

    fn save_window_size_key(&self, key: &str, size: WindowSize) -> Result<(), String> {
        if !size.width.is_finite()
            || !size.height.is_finite()
            || size.width < 1.0
            || size.height < 1.0
        {
            return Err("窗口尺寸无效".into());
        }
        self.connection
            .execute(
                "INSERT OR REPLACE INTO preferences (key, value) VALUES (?1, ?2)",
                params![
                    key,
                    serde_json::to_string(&size).map_err(|e| e.to_string())?
                ],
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

    pub fn insert_entry(&self, entry: &Entry) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT INTO entries VALUES (?1, 'custom', ?2)",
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

    pub fn plugins(&self) -> Result<Vec<PluginRow>, String> {
        let mut statement = self.connection.prepare(
            "SELECT id, manifest, package_hash, enabled, permissions FROM plugins ORDER BY installed_at DESC, id",
        ).map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok(PluginRow {
                    id: row.get(0)?,
                    manifest: row.get(1)?,
                    package_hash: row.get(2)?,
                    enabled: row.get(3)?,
                    permissions: row.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }

    pub fn plugin(&self, id: &str) -> Result<Option<PluginRow>, String> {
        use rusqlite::OptionalExtension;
        self.connection
            .query_row(
                "SELECT id, manifest, package_hash, enabled, permissions FROM plugins WHERE id=?1",
                [id],
                |row| {
                    Ok(PluginRow {
                        id: row.get(0)?,
                        manifest: row.get(1)?,
                        package_hash: row.get(2)?,
                        enabled: row.get(3)?,
                        permissions: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn install_plugin(
        &self,
        id: &str,
        manifest: &str,
        package_hash: &str,
        permissions: &[String],
    ) -> Result<(), String> {
        self.connection.execute(
            "INSERT INTO plugins(id, manifest, package_hash, enabled, permissions, installed_at) VALUES (?1, ?2, ?3, 1, ?4, ?5) ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest, package_hash=excluded.package_hash, permissions=excluded.permissions, installed_at=excluded.installed_at",
            params![id, manifest, package_hash, serde_json::to_string(permissions).map_err(|e| e.to_string())?, crate::model::now_millis()],
        ).map(|_| ()).map_err(|e| e.to_string())
    }

    pub fn backup_plugin_data(&self, id: &str, version: &str) -> Result<String, String> {
        let mut statement = self
            .connection
            .prepare("SELECT key, value FROM plugin_storage WHERE plugin_id=?1 ORDER BY key")
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let values = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let timestamp = crate::model::now_millis();
        let backup_id = crate::plugin::make_session_id(timestamp);
        self.connection.execute("INSERT INTO plugin_data_backups(id,plugin_id,version,created_at,data) VALUES (?1,?2,?3,?4,?5)",
            params![backup_id,id,version,timestamp,serde_json::to_string(&values).map_err(|e|e.to_string())?]).map_err(|e|e.to_string())?;
        // Keep ten recovery points per plugin. Backups are private host data.
        self.connection.execute("DELETE FROM plugin_data_backups WHERE plugin_id=?1 AND id NOT IN (SELECT id FROM plugin_data_backups WHERE plugin_id=?1 ORDER BY created_at DESC,rowid DESC LIMIT 10)", [id]).map_err(|e|e.to_string())?;
        Ok(backup_id)
    }

    pub fn plugin_has_data(&self, id: &str) -> Result<bool, String> {
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM plugin_storage WHERE plugin_id=?1)",
                [id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
    }

    pub fn install_plugin_data_policy(
        &self,
        id: &str,
        manifest: &str,
        hash: &str,
        permissions: &[String],
        reset_data: bool,
    ) -> Result<(), String> {
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        self.install_plugin(id, manifest, hash, permissions)?;
        if reset_data {
            transaction
                .execute("DELETE FROM plugin_storage WHERE plugin_id=?1", [id])
                .map_err(|error| error.to_string())?;
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    pub fn plugin_data_backups(&self, id: &str) -> Result<Vec<PluginDataBackup>, String> {
        let mut statement = self.connection.prepare("SELECT id,created_at,version FROM plugin_data_backups WHERE plugin_id=?1 ORDER BY created_at DESC,rowid DESC").map_err(|e|e.to_string())?;
        let result = statement
            .query_map([id], |row| {
                Ok(PluginDataBackup {
                    id: row.get(0)?,
                    created_at: row.get(1)?,
                    version: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string());
        result
    }

    pub fn restore_plugin_data_backup(&self, id: &str, backup_id: &str) -> Result<(), String> {
        let data: String = self
            .connection
            .query_row(
                "SELECT data FROM plugin_data_backups WHERE id=?1 AND plugin_id=?2",
                params![backup_id, id],
                |row| row.get(0),
            )
            .map_err(|_| "未找到此插件的数据备份。".to_string())?;
        let values: Vec<(String, String)> =
            serde_json::from_str(&data).map_err(|e| e.to_string())?;
        let size: usize = values
            .iter()
            .map(|(key, value)| key.len() + value.len())
            .sum();
        if size > crate::plugin::MAX_STORAGE_BYTES {
            return Err("数据备份超过插件存储限制。".into());
        }
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        transaction
            .execute("DELETE FROM plugin_storage WHERE plugin_id=?1", [id])
            .map_err(|e| e.to_string())?;
        for (key, value) in values {
            transaction
                .execute(
                    "INSERT INTO plugin_storage(plugin_id,key,value) VALUES (?1,?2,?3)",
                    params![id, key, value],
                )
                .map_err(|e| e.to_string())?;
        }
        transaction.commit().map_err(|e| e.to_string())
    }

    pub fn set_plugin_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        let changed = self
            .connection
            .execute(
                "UPDATE plugins SET enabled=?2 WHERE id=?1",
                params![id, enabled],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("未找到已安装的插件。".into());
        }
        Ok(())
    }

    pub fn set_plugin_permissions(&self, id: &str, permissions: &[String]) -> Result<(), String> {
        let changed = self
            .connection
            .execute(
                "UPDATE plugins SET permissions=?2 WHERE id=?1",
                params![
                    id,
                    serde_json::to_string(permissions).map_err(|e| e.to_string())?
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("未找到已安装的插件。".into());
        }
        Ok(())
    }

    pub fn remove_plugin(&self, id: &str) -> Result<(), String> {
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        transaction
            .execute("DELETE FROM plugin_storage WHERE plugin_id=?1", [id])
            .map_err(|e| e.to_string())?;
        transaction
            .execute("DELETE FROM plugin_data_backups WHERE plugin_id=?1", [id])
            .map_err(|e| e.to_string())?;
        let changed = transaction
            .execute("DELETE FROM plugins WHERE id=?1", [id])
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("未找到已安装的插件。".into());
        }
        transaction.commit().map_err(|e| e.to_string())
    }

    pub fn plugin_storage_get(&self, plugin_id: &str, key: &str) -> Result<Option<String>, String> {
        use rusqlite::OptionalExtension;
        self.connection
            .query_row(
                "SELECT value FROM plugin_storage WHERE plugin_id=?1 AND key=?2",
                params![plugin_id, key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn plugin_storage_set(
        &self,
        plugin_id: &str,
        key: &str,
        value: &str,
    ) -> Result<(), String> {
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let current: i64 = transaction.query_row(
            "SELECT COALESCE(SUM(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))), 0) FROM plugin_storage WHERE plugin_id=?1 AND key<>?2",
            params![plugin_id, key],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        if current as usize + key.len() + value.len() > crate::plugin::MAX_STORAGE_BYTES {
            return Err("插件本地存储空间已满（1 MB）。".into());
        }
        transaction.execute(
            "INSERT INTO plugin_storage(plugin_id, key, value) VALUES (?1, ?2, ?3) ON CONFLICT(plugin_id, key) DO UPDATE SET value=excluded.value",
            params![plugin_id, key, value],
        ).map_err(|e| e.to_string())?;
        transaction.commit().map_err(|e| e.to_string())
    }

    pub fn plugin_storage_delete(&self, plugin_id: &str, key: &str) -> Result<(), String> {
        self.connection
            .execute(
                "DELETE FROM plugin_storage WHERE plugin_id=?1 AND key=?2",
                params![plugin_id, key],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
