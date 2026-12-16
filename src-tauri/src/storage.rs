use crate::model::{Entry, Preferences, WindowSize};
use rusqlite::{params, Connection, OpenFlags};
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
    fn icon_repair_is_conditional_and_never_revives_or_overwrites_an_entry() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let target = LaunchTarget::Shell {
            path: r"C:\Tools\shortcut.lnk".into(),
        };
        db.save_entry(&Entry {
            id: "custom:shortcut".into(),
            title: "Shortcut".into(),
            subtitle: String::new(),
            kind: "app".into(),
            source: "custom".into(),
            target: target.clone(),
            icon: None,
            aliases: vec![],
            hidden: false,
        })
        .unwrap();

        db.update_entry_icon(
            "custom:shortcut",
            &target,
            None,
            Some(r"C:\cache\shortcut.png"),
        )
        .unwrap();
        assert_eq!(
            db.entries().unwrap()[0].icon.as_deref(),
            Some(r"C:\cache\shortcut.png")
        );

        // A user edit made after extraction must win over the stale result.
        let edited = Entry {
            icon: Some(r"C:\cache\edited.png".into()),
            ..db.entries().unwrap()[0].clone()
        };
        db.save_entry(&edited).unwrap();
        db.update_entry_icon(
            "custom:shortcut",
            &target,
            Some(r"C:\cache\shortcut.png"),
            Some(r"C:\cache\late.png"),
        )
        .unwrap();
        assert_eq!(
            db.entries().unwrap()[0].icon.as_deref(),
            Some(r"C:\cache\edited.png")
        );

        db.delete_entry("custom:shortcut").unwrap();
        db.update_entry_icon(
            "custom:shortcut",
            &target,
            Some(r"C:\cache\edited.png"),
            Some(r"C:\cache\late.png"),
        )
        .unwrap();
        assert!(db.entries().unwrap().is_empty());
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
        let legacy = WindowSize {
            width: 800.0,
            height: 312.0,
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
            db.save_window_size_key("window-size:main", legacy).unwrap();
            assert_eq!(db.window_size("main"), None);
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
            assert_eq!(db.legacy_launcher_size(), Some(legacy));
            assert_eq!(db.window_size("settings"), Some(settings));
            assert_eq!(db.plugin_window_size("dev.qtools.example"), Some(plugin));
            assert_eq!(db.plugin_window_size("dev.qtools.other"), None);
            assert_eq!(db.plugin_window_size("invalid"), None);
            assert_eq!(db.plugin_window_size("dev.qtools.legacy"), Some(main));
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn plugin_window_positions_are_namespaced_and_survive_reopening() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("positions.db");
        {
            let db = Database::open(&path).unwrap();
            db.save_plugin_window_position("dev.example.one", -1920, 240)
                .unwrap();
            db.save_plugin_window_position("dev.example.two", 180, -1080)
                .unwrap();
            assert!(db.save_plugin_window_position("invalid", 1, 2).is_err());
            db.connection
                .execute(
                    "INSERT INTO preferences (key, value) VALUES (?1, ?2)",
                    params![
                        "plugin-window-position:dev.example.corrupt",
                        "[1,2147483648]"
                    ],
                )
                .unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(
                db.plugin_window_position("dev.example.one"),
                Some((-1920, 240))
            );
            assert_eq!(
                db.plugin_window_position("dev.example.two"),
                Some((180, -1080))
            );
            assert_eq!(db.plugin_window_position("dev.example.missing"), None);
            assert_eq!(db.plugin_window_position("dev.example.corrupt"), None);
            assert_eq!(db.plugin_window_position("invalid"), None);
        }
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
    fn readonly_plugin_storage_is_namespaced_paginated_and_counts_utf8_bytes() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        assert_eq!(db.plugin_storage_usage("dev.example.one").unwrap(), (0, 0));
        assert_eq!(
            db.plugin_storage_keys("dev.example.one", 0, 10).unwrap(),
            (vec![], 0)
        );
        db.plugin_storage_set("dev.example.one", "a", "null")
            .unwrap();
        db.plugin_storage_set("dev.example.one", "主题", r#""深色""#)
            .unwrap();
        db.plugin_storage_set("dev.example.two", "other", "true")
            .unwrap();
        assert!(db.plugin_storage_has("dev.example.one", "a").unwrap());
        assert!(!db.plugin_storage_has("dev.example.one", "other").unwrap());
        assert_eq!(
            db.plugin_storage_keys("dev.example.one", 0, 1).unwrap(),
            (vec!["a".into()], 2)
        );
        assert_eq!(
            db.plugin_storage_keys("dev.example.one", 1, 1).unwrap(),
            (vec!["主题".into()], 2)
        );
        assert_eq!(
            db.plugin_storage_keys("dev.example.one", 20, 1).unwrap(),
            (vec![], 2)
        );
        assert_eq!(
            db.plugin_storage_get_many(
                "dev.example.one",
                &["主题".into(), "missing".into(), "a".into(), "other".into()]
            )
            .unwrap(),
            vec![
                ("主题".into(), r#""深色""#.into()),
                ("a".into(), "null".into())
            ]
        );
        let used = "a".len() + "null".len() + "主题".len() + r#""深色""#.len();
        assert_eq!(
            db.plugin_storage_usage("dev.example.one").unwrap(),
            (used as u64, 2)
        );
        db.plugin_storage_set("dev.example.one", "a", "false")
            .unwrap();
        assert_eq!(
            db.plugin_storage_usage("dev.example.one").unwrap(),
            (used as u64 + 1, 2)
        );
        db.plugin_storage_delete("dev.example.one", "主题").unwrap();
        assert_eq!(db.plugin_storage_usage("dev.example.one").unwrap(), (6, 1));
        assert_eq!(db.plugin_storage_usage("dev.example.two").unwrap(), (9, 1));
    }

    #[test]
    fn readonly_plugin_storage_usage_preserves_the_existing_quota() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        db.plugin_storage_set(
            "dev.example.one",
            "k",
            &"x".repeat(crate::plugin::MAX_STORAGE_BYTES - 1),
        )
        .unwrap();
        assert_eq!(
            db.plugin_storage_usage("dev.example.one").unwrap(),
            (crate::plugin::MAX_STORAGE_BYTES as u64, 1)
        );
        assert!(db
            .plugin_storage_set("dev.example.one", "next", "null")
            .is_err());
        assert!(!db.plugin_storage_has("dev.example.one", "next").unwrap());
        assert_eq!(
            db.plugin_storage_usage("dev.example.one").unwrap(),
            (crate::plugin::MAX_STORAGE_BYTES as u64, 1)
        );
    }

    #[test]
    fn development_registration_removal_preserves_data_and_checks_source_identity() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let id = "dev.example.source";
        db.install_plugin(id, "{}", "source-hash", &[]).unwrap();
        db.plugin_storage_set(id, "preference", "saved").unwrap();
        db.backup_plugin_data(id, "0.1.0").unwrap();
        db.detach_development_plugin(id, "different-hash").unwrap();
        assert!(db.plugin(id).unwrap().is_some());
        db.detach_development_plugin(id, "source-hash").unwrap();
        assert!(db.plugin(id).unwrap().is_none());
        assert_eq!(
            db.plugin_storage_get(id, "preference").unwrap().as_deref(),
            Some("saved")
        );
        assert_eq!(db.plugin_data_backups(id).unwrap().len(), 1);
        db.install_plugin(id, "{}", "source-hash", &[]).unwrap();
        assert_eq!(
            db.plugin_storage_get(id, "preference").unwrap().as_deref(),
            Some("saved")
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

    fn repository_snapshot() -> crate::plugin_repository::RepositorySnapshot {
        let mut snapshot = crate::plugin_repository::RepositorySnapshot::empty(
            crate::plugin_repository::Repository::parse("https://gitee.com/example/plugins")
                .unwrap(),
        );
        snapshot.checked_at = Some(1234);
        snapshot.plugins.push(serde_json::from_value(serde_json::json!({
            "manifest": {
                "manifestVersion": 2,
                "id": "dev.example.repository",
                "name": "Repository tool",
                "version": "1.2.3",
                "engines": { "qtools": ">=0.2.0, <1.0.0" },
                "entry": "index.html",
                "contributes": { "commands": [] }
            },
            "packageHash": "a".repeat(64),
            "compressedBytes": 1024,
            "downloadUrl": "https://gitee.com/example/plugins/releases/download/v1.2.3/tool.qplugin",
            "releaseUrl": "https://gitee.com/example/plugins/releases/tag/v1.2.3",
            "releaseTag": "v1.2.3",
            "releaseNotes": "A release with an independent plugin version.",
            "fingerprint": "asset-1234",
            "checksumVerified": true,
            "compatible": true
        })).unwrap());
        snapshot
    }

    #[test]
    fn repository_cache_and_install_source_survive_reopening_and_failed_refresh() {
        let path = std::env::temp_dir().join(format!(
            "qtools-repository-storage-{}-{}.db",
            std::process::id(),
            crate::plugin::make_session_id(crate::model::now_millis())
        ));
        let mut snapshot = repository_snapshot();
        let url = snapshot.repository.url.clone();
        {
            let db = Database::open(&path).unwrap();
            db.install_plugin_with_source(
                "dev.example.repository",
                "{}",
                "installed-hash",
                &["storage".into()],
                false,
                Some(&url),
            )
            .unwrap();
            db.plugin_storage_set("dev.example.repository", "format", "2")
                .unwrap();
            db.set_plugin_enabled("dev.example.repository", false)
                .unwrap();
            db.save_plugin_repository(&snapshot).unwrap();

            // A failed refresh updates the error while retaining the last successful catalog.
            snapshot.last_error = Some("network unavailable".into());
            db.save_plugin_repository(&snapshot).unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            let repositories = db.plugin_repositories().unwrap();
            assert_eq!(repositories.len(), 1);
            assert_eq!(repositories[0].checked_at, Some(1234));
            assert_eq!(
                repositories[0].last_error.as_deref(),
                Some("network unavailable")
            );
            assert_eq!(repositories[0].plugins[0].manifest.version, "1.2.3");
            assert!(repositories[0].plugins[0].checksum_verified);
            assert_eq!(db.plugin_sources().unwrap()["dev.example.repository"], url);
            assert!(
                !db.plugin("dev.example.repository")
                    .unwrap()
                    .unwrap()
                    .enabled
            );
            assert_eq!(
                db.plugin_storage_get("dev.example.repository", "format")
                    .unwrap()
                    .as_deref(),
                Some("2")
            );
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn unsubscribing_keeps_installed_plugin_data_and_source_identity() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let snapshot = repository_snapshot();
        let id = "dev.example.repository";
        db.save_plugin_repository(&snapshot).unwrap();
        db.install_plugin_with_source(id, "{}", "hash", &[], false, Some(&snapshot.repository.url))
            .unwrap();
        db.plugin_storage_set(id, "setting", "true").unwrap();

        db.remove_plugin_repository(&snapshot.repository.url)
            .unwrap();

        assert!(db.plugin_repositories().unwrap().is_empty());
        assert_eq!(db.plugin_sources().unwrap()[id], snapshot.repository.url);
        assert_eq!(db.plugin(id).unwrap().unwrap().package_hash, "hash");
        assert_eq!(
            db.plugin_storage_get(id, "setting").unwrap().as_deref(),
            Some("true")
        );
        db.save_plugin_repository(&snapshot).unwrap();
        assert_eq!(db.plugin_repositories().unwrap().len(), 1);
    }

    #[test]
    fn uninstall_removes_source_without_unsubscribing_the_shared_repository() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let snapshot = repository_snapshot();
        let id = "dev.example.repository";
        db.save_plugin_repository(&snapshot).unwrap();
        db.install_plugin_with_source(id, "{}", "hash", &[], false, Some(&snapshot.repository.url))
            .unwrap();
        db.install_plugin_with_source(
            "dev.example.other",
            "{}",
            "other",
            &[],
            false,
            Some(&snapshot.repository.url),
        )
        .unwrap();
        db.plugin_storage_set(id, "setting", "true").unwrap();
        db.backup_plugin_data(id, "1.0.0").unwrap();

        db.remove_plugin(id).unwrap();

        assert!(db.plugin(id).unwrap().is_none());
        assert!(!db.plugin_sources().unwrap().contains_key(id));
        assert_eq!(
            db.plugin_sources().unwrap()["dev.example.other"],
            snapshot.repository.url
        );
        assert!(db.plugin_storage_get(id, "setting").unwrap().is_none());
        assert!(db.plugin_data_backups(id).unwrap().is_empty());
        assert_eq!(db.plugin_repositories().unwrap().len(), 1);
    }

    #[test]
    fn failed_source_write_rolls_back_plugin_upgrade_and_data_reset() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let id = "dev.example.repository";
        let old_source = "https://gitee.com/example/plugins";
        db.install_plugin_with_source(
            id,
            "old manifest",
            "old hash",
            &["storage".into()],
            false,
            Some(old_source),
        )
        .unwrap();
        db.set_plugin_enabled(id, false).unwrap();
        db.plugin_storage_set(id, "setting", "true").unwrap();
        db.connection
            .execute_batch(
                "CREATE TRIGGER reject_source_change BEFORE INSERT ON plugin_sources
             WHEN NEW.repository_url != 'https://gitee.com/example/plugins'
             BEGIN SELECT RAISE(ABORT, 'source write failed'); END;",
            )
            .unwrap();

        assert!(db
            .install_plugin_with_source(
                id,
                "new manifest",
                "new hash",
                &["network.request".into()],
                true,
                Some("https://github.com/another/plugins"),
            )
            .is_err());

        let installed = db.plugin(id).unwrap().unwrap();
        assert_eq!(installed.manifest, "old manifest");
        assert_eq!(installed.package_hash, "old hash");
        assert_eq!(installed.permissions, r#"["storage"]"#);
        assert!(!installed.enabled);
        assert_eq!(db.plugin_sources().unwrap()[id], old_source);
        assert_eq!(
            db.plugin_storage_get(id, "setting").unwrap().as_deref(),
            Some("true")
        );
    }

    #[test]
    fn local_reinstall_preserves_tracking_and_never_assigns_another_plugins_source() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let id = "dev.example.repository";
        let source = "https://gitee.com/example/plugins";
        db.install_plugin_with_source(id, "{}", "old hash", &[], false, Some(source))
            .unwrap();

        db.install_plugin_data_policy(id, "{}", "local hash", &[], false)
            .unwrap();
        db.install_plugin_data_policy("dev.example.local", "{}", "untracked hash", &[], false)
            .unwrap();

        assert_eq!(db.plugin_sources().unwrap()[id], source);
        assert!(!db
            .plugin_sources()
            .unwrap()
            .contains_key("dev.example.local"));
        assert_eq!(db.plugin(id).unwrap().unwrap().package_hash, "local hash");
    }

    #[test]
    fn repository_schema_migration_preserves_v3_preferences_and_plugin_data() {
        let path = std::env::temp_dir().join(format!(
            "qtools-repository-migration-{}-{}.db",
            std::process::id(),
            crate::plugin::make_session_id(crate::model::now_millis())
        ));
        {
            let mut connection = Connection::open(&path).unwrap();
            migrate_schema(&mut connection, &DATABASE_MIGRATIONS[..3]).unwrap();
            connection
                .execute(
                    "INSERT INTO preferences(key,value) VALUES ('general',?1)",
                    [serde_json::to_string(&Preferences {
                        theme: "dark".into(),
                        ..Default::default()
                    })
                    .unwrap()],
                )
                .unwrap();
            connection.execute("INSERT INTO plugins(id,manifest,package_hash,enabled,permissions,installed_at) VALUES ('dev.example.legacy','{}','old hash',0,'[\"storage\"]',1)", []).unwrap();
            connection.execute("INSERT INTO plugin_storage(plugin_id,key,value) VALUES ('dev.example.legacy','setting','true')", []).unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(db.preferences().theme, "dark");
            assert!(db.plugin_sources().unwrap().is_empty());
            assert!(db.plugin_repositories().unwrap().is_empty());
            let legacy = db.plugin("dev.example.legacy").unwrap().unwrap();
            assert_eq!(legacy.package_hash, "old hash");
            assert_eq!(legacy.permissions, r#"["storage"]"#);
            assert!(!legacy.enabled);
            assert_eq!(
                db.plugin_storage_get("dev.example.legacy", "setting")
                    .unwrap()
                    .as_deref(),
                Some("true")
            );
            let version: usize = db
                .connection
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(version, DATABASE_MIGRATIONS.len());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn legacy_snapshot_migrates_only_its_memory_copy_before_merging() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("legacy.db");
        {
            let mut connection = Connection::open(&path).unwrap();
            migrate_schema(&mut connection, &DATABASE_MIGRATIONS[..3]).unwrap();
            connection
                .execute(
                    "INSERT INTO preferences(key,value) VALUES ('general',?1)",
                    [serde_json::to_string(&Preferences {
                        theme: "dark".into(),
                        ..Default::default()
                    })
                    .unwrap()],
                )
                .unwrap();
            connection
                .execute_batch(
                    "INSERT INTO usage(id,last_used,count) VALUES ('app:legacy',1234,7);
                 INSERT INTO plugins(id,manifest,package_hash,enabled,permissions,installed_at)
                 VALUES ('dev.example.legacy','{}','legacy-hash',0,'[]',1);
                 INSERT INTO plugin_storage(plugin_id,key,value)
                 VALUES ('dev.example.legacy','setting','saved');",
                )
                .unwrap();
        }
        let original_bytes = std::fs::read(&path).unwrap();

        let mut snapshot = Database::snapshot(&path).unwrap();
        assert_eq!(
            snapshot
                .connection
                .query_row("PRAGMA user_version", [], |row| row.get::<_, usize>(0))
                .unwrap(),
            DATABASE_MIGRATIONS.len()
        );
        assert!(snapshot.plugin_repositories().unwrap().is_empty());
        let mut target = Database::open(Path::new(":memory:")).unwrap();
        assert!(target
            .merge_legacy_profile(
                &mut snapshot,
                &root.path().join("old-cache/icons"),
                &root.path().join("new-cache/icons"),
            )
            .unwrap());
        assert_eq!(target.preferences().theme, "dark");
        assert_eq!(target.usage().unwrap()["app:legacy"].count, 7);
        let plugin = target.plugin("dev.example.legacy").unwrap().unwrap();
        assert_eq!(plugin.package_hash, "legacy-hash");
        assert!(!plugin.enabled);
        assert_eq!(
            target
                .plugin_storage_get("dev.example.legacy", "setting")
                .unwrap()
                .as_deref(),
            Some("saved")
        );
        drop(snapshot);

        let source = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(
            source
                .query_row("PRAGMA user_version", [], |row| row.get::<_, usize>(0))
                .unwrap(),
            3
        );
        assert_eq!(
            source
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('plugin_repositories','plugin_sources')",
                    [],
                    |row| row.get::<_, usize>(0),
                )
                .unwrap(),
            0
        );
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
    }

    #[test]
    fn legacy_snapshot_includes_committed_wal_data_and_stays_independent() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("legacy.db");
        let wal_path = root.path().join("legacy.db-wal");
        let mut writer = Connection::open(&path).unwrap();
        writer.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        migrate_schema(&mut writer, &DATABASE_MIGRATIONS[..3]).unwrap();
        writer
            .execute(
                "INSERT INTO usage(id,last_used,count) VALUES ('app:legacy',1234,7)",
                [],
            )
            .unwrap();
        let original_database = std::fs::read(&path).unwrap();
        let original_wal = std::fs::read(&wal_path).unwrap();
        assert!(!original_wal.is_empty());

        let snapshot = Database::snapshot(&path).unwrap();
        assert_eq!(snapshot.usage().unwrap()["app:legacy"].count, 7);
        assert_eq!(std::fs::read(&path).unwrap(), original_database);
        assert_eq!(std::fs::read(&wal_path).unwrap(), original_wal);
        assert_eq!(
            writer
                .query_row("PRAGMA user_version", [], |row| row.get::<_, usize>(0))
                .unwrap(),
            3
        );

        writer
            .execute("UPDATE usage SET count=8 WHERE id='app:legacy'", [])
            .unwrap();
        assert_eq!(snapshot.usage().unwrap()["app:legacy"].count, 7);
        snapshot.record_use("app:snapshot-only").unwrap();
        assert_eq!(
            writer
                .query_row(
                    "SELECT COUNT(*) FROM usage WHERE id='app:snapshot-only'",
                    [],
                    |row| row.get::<_, usize>(0),
                )
                .unwrap(),
            0
        );
    }

    #[test]
    fn portable_profile_merge_preserves_history_plugins_and_rebases_custom_icons_once() {
        let root = tempfile::tempdir().unwrap();
        let old_icon_directory = root.path().join("old-cache/icons");
        let new_icon_directory = root.path().join("portable/cache/icons");
        std::fs::create_dir_all(&old_icon_directory).unwrap();
        std::fs::create_dir_all(&new_icon_directory).unwrap();
        std::fs::write(old_icon_directory.join("shortcut.png"), b"old icon").unwrap();
        std::fs::write(new_icon_directory.join("shortcut.png"), b"copied icon").unwrap();

        let old_path = root.path().join("old/qtools.db");
        let new_path = root.path().join("portable/qtools.db");
        std::fs::create_dir_all(old_path.parent().unwrap()).unwrap();
        std::fs::create_dir_all(new_path.parent().unwrap()).unwrap();
        {
            let old = Database::open(&old_path).unwrap();
            old.save_preferences(&Preferences {
                theme: "dark".into(),
                ..Default::default()
            })
            .unwrap();
            old.record_use("app:example").unwrap();
            old.connection.execute(
                "INSERT OR REPLACE INTO usage(id,last_used,count) VALUES ('app:example',1234,7)", [],
            ).unwrap();
            let mut shortcut = Entry {
                id: "custom:shortcut".into(),
                title: "Shortcut".into(),
                subtitle: String::new(),
                kind: "app".into(),
                source: "custom".into(),
                target: LaunchTarget::Shell {
                    path: "C:\\Tools\\shortcut.exe".into(),
                },
                icon: Some(
                    old_icon_directory
                        .join("shortcut.png")
                        .to_string_lossy()
                        .into_owned(),
                ),
                aliases: vec!["legacy".into()],
                hidden: false,
            };
            old.save_entry(&shortcut).unwrap();
            old.install_plugin("dev.example.legacy", "{}", "legacy-hash", &[])
                .unwrap();
            old.plugin_storage_set("dev.example.legacy", "setting", "saved")
                .unwrap();
            old.set_plugin_enabled("dev.example.legacy", false).unwrap();
            shortcut.title = "unused mutation".into();
        }
        {
            let mut target = Database::open(&new_path).unwrap();
            target
                .save_preferences(&Preferences {
                    theme: "light".into(),
                    ..Default::default()
                })
                .unwrap();
            target.record_use("app:example").unwrap();
            assert!(target
                .merge_legacy_profile(
                    &mut Database::open(&old_path).unwrap(),
                    &old_icon_directory,
                    &new_icon_directory,
                )
                .unwrap());
            assert!(!target
                .merge_legacy_profile(
                    &mut Database::open(&old_path).unwrap(),
                    &old_icon_directory,
                    &new_icon_directory,
                )
                .unwrap());
            assert_eq!(target.preferences().theme, "light");
            assert_eq!(target.usage().unwrap()["app:example"].count, 8);
            let plugin = target.plugin("dev.example.legacy").unwrap().unwrap();
            assert!(!plugin.enabled);
            assert_eq!(
                target
                    .plugin_storage_get("dev.example.legacy", "setting")
                    .unwrap()
                    .as_deref(),
                Some("saved")
            );
            let mut entries = target.entries().unwrap();
            let shortcut = entries
                .iter_mut()
                .find(|entry| entry.id == "custom:shortcut")
                .unwrap();
            assert_eq!(
                shortcut.icon.as_deref(),
                Some(new_icon_directory.join("shortcut.png").to_str().unwrap())
            );
            assert_eq!(shortcut.aliases, ["legacy"]);
        }
        std::fs::remove_file(old_path).unwrap();
        std::fs::remove_file(new_path).unwrap();
    }
}

#[cfg(test)]
mod development_registration_tests {
    use super::*;
    use serde_json::json;

    fn projected_manifest(id: &str) -> String {
        json!({"id":id,"name":"Development project"}).to_string()
    }

    #[test]
    fn same_source_id_coexists_with_release_without_copying_or_disabling_release_data() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let source = "dev.example.project";
        let target = "dev.example.project.dev.1234";
        database
            .install_plugin(source, &projected_manifest(source), "release-hash", &[])
            .unwrap();
        database
            .plugin_storage_set(source, "setting", "release value")
            .unwrap();
        database
            .save_plugin_window_position(source, 120, 240)
            .unwrap();
        database
            .register_development_plugin(
                target,
                &projected_manifest(target),
                "source-hash",
                &[],
                Some(source),
                |copy| {
                    assert!(!copy);
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(
            database.plugin(source).unwrap().unwrap().package_hash,
            "release-hash"
        );
        assert!(database.plugin(source).unwrap().unwrap().enabled);
        assert_eq!(
            database
                .plugin_storage_get(source, "setting")
                .unwrap()
                .as_deref(),
            Some("release value")
        );
        assert!(database
            .plugin_storage_get(target, "setting")
            .unwrap()
            .is_none());
        assert_eq!(database.plugin_window_position(source), Some((120, 240)));
        assert_eq!(database.plugin_window_position(target), None);
        assert!(database.plugin(target).unwrap().unwrap().enabled);
    }

    #[test]
    fn owned_legacy_data_is_copied_once_and_existing_development_values_win() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let source = "dev.example.project";
        let target = "dev.example.project.dev.1234";
        database
            .install_plugin(source, &projected_manifest(source), "source-hash", &[])
            .unwrap();
        database
            .plugin_storage_set(source, "setting", "legacy setting")
            .unwrap();
        database
            .plugin_storage_set(source, "migrate-once", "saved state")
            .unwrap();
        database
            .plugin_storage_set(target, "setting", "new setting")
            .unwrap();
        database
            .save_plugin_window_size(
                source,
                WindowSize {
                    width: 700.0,
                    height: 500.0,
                },
            )
            .unwrap();
        database
            .save_plugin_window_size(
                target,
                WindowSize {
                    width: 900.0,
                    height: 600.0,
                },
            )
            .unwrap();
        database
            .save_plugin_window_position(source, -30, 240)
            .unwrap();
        database
            .set_entry_state(&format!("plugin:{source}/main"), true, &["custom".into()])
            .unwrap();
        database
            .record_use(&format!("plugin:{source}/main"))
            .unwrap();
        database.backup_plugin_data(source, "0.1.0").unwrap();
        database
            .register_development_plugin(
                target,
                &projected_manifest(target),
                "source-hash",
                &[],
                Some(source),
                |copy| {
                    assert!(copy);
                    Ok(())
                },
            )
            .unwrap();
        assert!(database.plugin(source).unwrap().is_none());
        assert_eq!(
            database
                .plugin_storage_get(source, "setting")
                .unwrap()
                .as_deref(),
            Some("legacy setting")
        );
        assert_eq!(
            database
                .plugin_storage_get(target, "setting")
                .unwrap()
                .as_deref(),
            Some("new setting")
        );
        assert_eq!(
            database
                .plugin_storage_get(target, "migrate-once")
                .unwrap()
                .as_deref(),
            Some("saved state")
        );
        assert_eq!(database.plugin_window_size(target).unwrap().width, 900.0);
        assert_eq!(database.plugin_window_position(target), Some((-30, 240)));
        assert_eq!(database.plugin_data_backups(source).unwrap().len(), 1);
        assert_eq!(database.plugin_data_backups(target).unwrap().len(), 1);
        let state: (bool, String) = database
            .connection
            .query_row(
                "SELECT hidden,aliases FROM entry_state WHERE id=?1",
                [format!("plugin:{target}/main")],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!(state.0);
        assert_eq!(state.1, "[\"custom\"]");
        assert_eq!(
            database
                .connection
                .query_row(
                    "SELECT count FROM usage WHERE id=?1",
                    [format!("plugin:{target}/main")],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );

        // A retry after registry recovery must not resurrect data deliberately
        // deleted from the new development identity.
        database
            .plugin_storage_delete(target, "migrate-once")
            .unwrap();
        database
            .install_plugin(source, &projected_manifest(source), "source-hash", &[])
            .unwrap();
        database
            .register_development_plugin(
                target,
                &projected_manifest(target),
                "source-hash",
                &[],
                Some(source),
                |copy| {
                    assert!(!copy);
                    Ok(())
                },
            )
            .unwrap();
        assert!(database
            .plugin_storage_get(target, "migrate-once")
            .unwrap()
            .is_none());
        assert_eq!(database.plugin_data_backups(target).unwrap().len(), 1);
        assert!(database.plugin(source).unwrap().is_none());
    }

    #[test]
    fn registry_or_file_copy_failure_rolls_back_registration_and_retries_migration() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let source = "dev.example.project";
        let target = "dev.example.project.dev.1234";
        database
            .install_plugin(source, &projected_manifest(source), "source-hash", &[])
            .unwrap();
        database
            .plugin_storage_set(source, "saved", "legacy state")
            .unwrap();
        let failed = database.register_development_plugin(
            target,
            &projected_manifest(target),
            "source-hash",
            &[],
            Some(source),
            |copy| {
                assert!(copy);
                Err("simulated registry persistence failure".into())
            },
        );
        assert!(failed.is_err());
        assert!(database.plugin(source).unwrap().is_some());
        assert!(database.plugin(target).unwrap().is_none());
        assert!(database
            .plugin_storage_get(target, "saved")
            .unwrap()
            .is_none());
        assert_eq!(
            database
                .plugin_storage_get(source, "saved")
                .unwrap()
                .as_deref(),
            Some("legacy state")
        );
        database
            .register_development_plugin(
                target,
                &projected_manifest(target),
                "source-hash",
                &[],
                Some(source),
                |copy| {
                    assert!(copy);
                    Ok(())
                },
            )
            .unwrap();
        assert!(database.plugin(source).unwrap().is_none());
        assert_eq!(
            database
                .plugin_storage_get(target, "saved")
                .unwrap()
                .as_deref(),
            Some("legacy state")
        );
    }

    #[test]
    fn generated_identity_collision_never_changes_the_existing_plugin() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let source = "dev.example.project";
        let target = "dev.example.project.dev.1234";
        database
            .install_plugin(source, &projected_manifest(source), "source-hash", &[])
            .unwrap();
        database
            .install_plugin(target, &projected_manifest(target), "other-package", &[])
            .unwrap();
        database
            .plugin_storage_set(target, "private", "retain")
            .unwrap();
        assert!(database
            .register_development_plugin(
                target,
                &projected_manifest(target),
                "source-hash",
                &[],
                Some(source),
                |_| panic!("collision must not persist a registry")
            )
            .is_err());
        assert_eq!(
            database.plugin(target).unwrap().unwrap().package_hash,
            "other-package"
        );
        assert_eq!(
            database
                .plugin_storage_get(target, "private")
                .unwrap()
                .as_deref(),
            Some("retain")
        );
        assert!(database.plugin(source).unwrap().is_some());
    }

    #[test]
    fn a_fresh_development_import_cannot_claim_unregistered_source_data() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let source = "dev.example.project";
        let target = "dev.example.project.dev.1234";
        database
            .install_plugin(source, &projected_manifest(source), "source-hash", &[])
            .unwrap();
        database
            .plugin_storage_set(source, "private", "old data")
            .unwrap();
        database
            .register_development_plugin(
                target,
                &projected_manifest(target),
                "source-hash",
                &[],
                None,
                |copy| {
                    assert!(!copy);
                    Ok(())
                },
            )
            .unwrap();
        assert!(database.plugin(source).unwrap().is_some());
        assert!(database
            .plugin_storage_get(target, "private")
            .unwrap()
            .is_none());
    }
}

const DATABASE_MIGRATIONS: &[&str] = &["CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, source TEXT NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entry_state (id TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0, aliases TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, last_used INTEGER NOT NULL, count INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS plugins (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, package_hash TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, permissions TEXT NOT NULL DEFAULT '[]', installed_at INTEGER NOT NULL);
     CREATE TABLE IF NOT EXISTS plugin_storage (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(plugin_id, key));",
    "CREATE TABLE plugin_data_backups (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, version TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL);
     CREATE INDEX plugin_data_backups_plugin ON plugin_data_backups(plugin_id, created_at);",
    "CREATE TABLE plugin_repositories (url TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
     CREATE TABLE plugin_sources (plugin_id TEXT PRIMARY KEY, repository_url TEXT NOT NULL);"];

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

    /// Read a consistent legacy profile, including committed WAL changes, without
    /// upgrading its schema or changing its journal mode on disk.
    pub fn snapshot(path: &Path) -> Result<Self, String> {
        let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| error.to_string())?;
        let mut connection = Connection::open_in_memory().map_err(|error| error.to_string())?;
        {
            let backup = rusqlite::backup::Backup::new(&source, &mut connection)
                .map_err(|error| error.to_string())?;
            // Copy in one step so a busy legacy database fails instead of
            // retrying indefinitely during application startup.
            if backup.step(-1).map_err(|error| error.to_string())?
                != rusqlite::backup::StepResult::Done
            {
                return Err("旧版数据库正忙，请退出旧版 Qtools 后重试。".into());
            }
        }
        migrate_schema(&mut connection, DATABASE_MIGRATIONS)?;
        Ok(Self { connection })
    }

    /// Create a transactionally consistent on-disk copy. SQLite's backup API
    /// includes committed WAL pages; copying the main database file alone
    /// would not be a valid upgrade recovery point.
    pub fn backup_to(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut destination = Connection::open(path).map_err(|error| error.to_string())?;
        let backup = rusqlite::backup::Backup::new(&self.connection, &mut destination)
            .map_err(|error| error.to_string())?;
        if backup.step(-1).map_err(|error| error.to_string())? != rusqlite::backup::StepResult::Done
        {
            return Err("数据库正在更新，无法完成一致备份。".into());
        }
        drop(backup);
        destination
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|error| error.to_string())?;
        Ok(())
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

    pub fn plugin_shortcuts(&self) -> Result<Vec<crate::plugin_shortcuts::Binding>, String> {
        use rusqlite::OptionalExtension;
        self.connection
            .query_row(
                "SELECT value FROM preferences WHERE key='plugin-command-shortcuts'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .map(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))
            .unwrap_or_else(|| Ok(Vec::new()))
    }

    pub fn save_plugin_shortcuts(
        &self,
        shortcuts: &[crate::plugin_shortcuts::Binding],
    ) -> Result<(), String> {
        if shortcuts.len() > crate::plugin_shortcuts::MAX_BINDINGS {
            return Err("插件快捷键数量超出上限。".into());
        }
        let value = serde_json::to_string(shortcuts).map_err(|error| error.to_string())?;
        if value.len() > 64 * 1024 {
            return Err("插件快捷键配置超过 64 KiB。".into());
        }
        self.connection
            .execute(
                "INSERT OR REPLACE INTO preferences (key, value) VALUES ('plugin-command-shortcuts', ?1)",
                [value],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// Merge data from the pre-portable user profile without replacing values
    /// already created in the portable profile. The marker and all imported
    /// rows are committed together so a failed migration can be retried.
    pub fn merge_legacy_profile(
        &mut self,
        source: &mut Database,
        old_icon_directory: &Path,
        new_icon_directory: &Path,
    ) -> Result<bool, String> {
        const MIGRATION_KEY: &str = "migration:portable-profile-v1";
        if self.legacy_profile_migrated()? {
            return Ok(false);
        }

        let (
            preferences,
            entries,
            states,
            usage,
            plugins,
            plugin_storage,
            backups,
            repositories,
            sources,
        ) = {
            let transaction = source
                .connection
                .transaction()
                .map_err(|error| error.to_string())?;
            let preferences = transaction
                .prepare("SELECT key,value FROM preferences")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let entries = transaction
                .prepare("SELECT id,source,value FROM entries")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|error| error.to_string())?
                .map(|row| {
                    let (id, source, value) = row.map_err(|error| error.to_string())?;
                    let mut entry: Entry = serde_json::from_str(&value)
                        .map_err(|error| format!("旧版入口无法读取：{error}"))?;
                    if let Some(icon) = entry.icon.as_deref() {
                        let icon_path = Path::new(icon);
                        if icon_path.starts_with(old_icon_directory) {
                            if let Some(file_name) = icon_path.file_name() {
                                let new_icon = new_icon_directory.join(file_name);
                                entry.icon = new_icon
                                    .is_file()
                                    .then(|| new_icon.to_string_lossy().into_owned());
                            } else {
                                entry.icon = None;
                            }
                        }
                    }
                    let value = serde_json::to_string(&entry).map_err(|error| error.to_string())?;
                    Ok((id, source, value))
                })
                .collect::<Result<Vec<_>, String>>()?;
            let states = transaction
                .prepare("SELECT id,hidden,aliases FROM entry_state")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, bool>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let usage = transaction
                .prepare("SELECT id,last_used,count FROM usage")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, u64>(1)?,
                        row.get::<_, u64>(2)?,
                    ))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let plugins = transaction
                .prepare(
                    "SELECT id,manifest,package_hash,enabled,permissions,installed_at FROM plugins",
                )
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, bool>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, u64>(5)?,
                    ))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let plugin_storage = transaction
                .prepare("SELECT plugin_id,key,value FROM plugin_storage")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let backups = transaction
                .prepare("SELECT id,plugin_id,version,created_at,data FROM plugin_data_backups")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u64>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let repositories = transaction
                .prepare("SELECT url,snapshot FROM plugin_repositories")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let sources = transaction
                .prepare("SELECT plugin_id,repository_url FROM plugin_sources")
                .map_err(|error| error.to_string())?
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            transaction.commit().map_err(|error| error.to_string())?;
            (
                preferences,
                entries,
                states,
                usage,
                plugins,
                plugin_storage,
                backups,
                repositories,
                sources,
            )
        };

        let transaction = self
            .connection
            .transaction()
            .map_err(|error| error.to_string())?;
        for (key, value) in preferences {
            transaction
                .execute(
                    "INSERT OR IGNORE INTO preferences(key,value) VALUES (?1,?2)",
                    params![key, value],
                )
                .map_err(|error| error.to_string())?;
        }
        for (id, source, value) in entries {
            transaction
                .execute(
                    "INSERT OR IGNORE INTO entries(id,source,value) VALUES (?1,?2,?3)",
                    params![id, source, value],
                )
                .map_err(|error| error.to_string())?;
        }
        for (id, hidden, aliases) in states {
            transaction
                .execute(
                    "INSERT OR IGNORE INTO entry_state(id,hidden,aliases) VALUES (?1,?2,?3)",
                    params![id, hidden, aliases],
                )
                .map_err(|error| error.to_string())?;
        }
        for (id, last_used, count) in usage {
            transaction.execute("INSERT INTO usage(id,last_used,count) VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET last_used=MAX(last_used,excluded.last_used), count=count+excluded.count", params![id,last_used,count]).map_err(|error| error.to_string())?;
        }
        for (id, manifest, hash, enabled, permissions, installed_at) in plugins {
            transaction.execute("INSERT OR IGNORE INTO plugins(id,manifest,package_hash,enabled,permissions,installed_at) VALUES (?1,?2,?3,?4,?5,?6)", params![id,manifest,hash,enabled,permissions,installed_at]).map_err(|error| error.to_string())?;
        }
        for (plugin_id, key, value) in plugin_storage {
            transaction
                .execute(
                    "INSERT OR IGNORE INTO plugin_storage(plugin_id,key,value) VALUES (?1,?2,?3)",
                    params![plugin_id, key, value],
                )
                .map_err(|error| error.to_string())?;
        }
        for (id, plugin_id, version, created_at, data) in backups {
            transaction.execute("INSERT OR IGNORE INTO plugin_data_backups(id,plugin_id,version,created_at,data) VALUES (?1,?2,?3,?4,?5)", params![id,plugin_id,version,created_at,data]).map_err(|error| error.to_string())?;
        }
        for (url, snapshot) in repositories {
            transaction
                .execute(
                    "INSERT OR IGNORE INTO plugin_repositories(url,snapshot) VALUES (?1,?2)",
                    params![url, snapshot],
                )
                .map_err(|error| error.to_string())?;
        }
        for (plugin_id, repository_url) in sources {
            transaction
                .execute(
                    "INSERT OR IGNORE INTO plugin_sources(plugin_id,repository_url) VALUES (?1,?2)",
                    params![plugin_id, repository_url],
                )
                .map_err(|error| error.to_string())?;
        }
        transaction
            .execute(
                "INSERT INTO preferences(key,value) VALUES (?1,'1')",
                [MIGRATION_KEY],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(true)
    }

    pub fn legacy_profile_migrated(&self) -> Result<bool, String> {
        self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM preferences WHERE key='migration:portable-profile-v1')",
            [],
            |row| row.get(0),
        ).map_err(|error| error.to_string())
    }

    pub fn window_size(&self, label: &str) -> Option<WindowSize> {
        match label {
            "main" => self.read_window_size("window-size:main:manual"),
            "settings" => self.read_window_size("window-size:settings"),
            _ => None,
        }
    }

    pub fn legacy_launcher_size(&self) -> Option<WindowSize> {
        self.read_window_size("window-size:main")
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

    pub fn plugin_window_position(&self, plugin_id: &str) -> Option<(i32, i32)> {
        if !crate::plugin::valid_plugin_id(plugin_id) {
            return None;
        }
        self.connection
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [format!("plugin-window-position:{plugin_id}")],
                |row| row.get::<_, String>(0),
            )
            .ok()
            .and_then(|value| serde_json::from_str(&value).ok())
    }

    pub fn save_plugin_window_position(
        &self,
        plugin_id: &str,
        x: i32,
        y: i32,
    ) -> Result<(), String> {
        if !crate::plugin::valid_plugin_id(plugin_id) {
            return Err("插件 ID 无效".into());
        }
        self.connection
            .execute(
                "INSERT OR REPLACE INTO preferences (key,value) VALUES (?1,?2)",
                params![
                    format!("plugin-window-position:{plugin_id}"),
                    serde_json::to_string(&(x, y)).map_err(|error| error.to_string())?
                ],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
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
        match label {
            "main" => self.save_window_size_key("window-size:main:manual", size),
            "settings" => self.save_window_size_key("window-size:settings", size),
            _ => Err("窗口类型无效".into()),
        }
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

    /// Update only the icon produced for the entry that was inspected.  Icon
    /// extraction runs outside the database mutex, so the target and the
    /// previous icon are checked again before writing.  This prevents a late
    /// extraction from reviving a deleted shortcut or overwriting an edit made
    /// while extraction was in progress.
    pub fn update_entry_icon(
        &self,
        id: &str,
        target: &crate::model::LaunchTarget,
        previous_icon: Option<&str>,
        icon: Option<&str>,
    ) -> Result<(), String> {
        use rusqlite::OptionalExtension;

        let current = self
            .connection
            .query_row(
                "SELECT source,value FROM entries WHERE id=?1",
                [id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let Some((source, value)) = current else {
            return Ok(());
        };
        if source != "custom" {
            return Ok(());
        }
        let mut entry: Entry =
            serde_json::from_str(&value).map_err(|error| format!("索引缓存无法读取：{error}"))?;
        if serde_json::to_value(&entry.target).map_err(|error| error.to_string())?
            != serde_json::to_value(target).map_err(|error| error.to_string())?
            || entry.icon.as_deref() != previous_icon
        {
            return Ok(());
        }
        entry.icon = icon.map(str::to_owned);
        let value = serde_json::to_string(&entry).map_err(|error| error.to_string())?;
        self.connection
            .execute(
                "UPDATE entries SET value=?2 WHERE id=?1 AND source='custom'",
                params![id, value],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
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
        self.install_plugin_with_source(id, manifest, hash, permissions, reset_data, None)
    }

    pub fn install_plugin_with_source(
        &self,
        id: &str,
        manifest: &str,
        hash: &str,
        permissions: &[String],
        reset_data: bool,
        repository_url: Option<&str>,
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
        if let Some(url) = repository_url {
            transaction.execute(
                "INSERT INTO plugin_sources(plugin_id,repository_url) VALUES (?1,?2) ON CONFLICT(plugin_id) DO UPDATE SET repository_url=excluded.repository_url",
                params![id, url],
            ).map_err(|error| error.to_string())?;
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    pub fn plugin_sources(&self) -> Result<HashMap<String, String>, String> {
        let mut statement = self
            .connection
            .prepare("SELECT plugin_id,repository_url FROM plugin_sources")
            .map_err(|error| error.to_string())?;
        let result = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|error| error.to_string())?
            .collect::<Result<HashMap<String, String>, _>>()
            .map_err(|error| error.to_string());
        result
    }

    pub fn plugin_repositories(
        &self,
    ) -> Result<Vec<crate::plugin_repository::RepositorySnapshot>, String> {
        let mut statement = self
            .connection
            .prepare("SELECT snapshot FROM plugin_repositories ORDER BY rowid")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        rows.map(|row| {
            serde_json::from_str(&row.map_err(|error| error.to_string())?)
                .map_err(|error| format!("插件仓库缓存格式无效：{error}"))
        })
        .collect()
    }

    pub fn save_plugin_repository(
        &self,
        snapshot: &crate::plugin_repository::RepositorySnapshot,
    ) -> Result<(), String> {
        self.connection.execute(
            "INSERT INTO plugin_repositories(url,snapshot) VALUES (?1,?2) ON CONFLICT(url) DO UPDATE SET snapshot=excluded.snapshot",
            params![snapshot.repository.url, serde_json::to_string(snapshot).map_err(|error| error.to_string())?],
        ).map(|_| ()).map_err(|error| error.to_string())
    }

    pub fn remove_plugin_repository(&self, url: &str) -> Result<(), String> {
        self.connection
            .execute("DELETE FROM plugin_repositories WHERE url=?1", [url])
            .map(|_| ())
            .map_err(|error| error.to_string())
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

    /// Register a projected development manifest and retire only an owned
    /// legacy registration. Copies and the migration marker share a transaction;
    /// the original data stays available for recovery.
    pub fn register_development_plugin(
        &self,
        id: &str,
        manifest: &str,
        package_hash: &str,
        permissions: &[String],
        legacy_id: Option<&str>,
        persist: impl FnOnce(bool) -> Result<(), String>,
    ) -> Result<(), String> {
        use rusqlite::OptionalExtension;

        if !crate::plugin::valid_plugin_id(id)
            || legacy_id
                .is_some_and(|legacy| !crate::plugin::valid_plugin_id(legacy) || legacy == id)
            || serde_json::from_str::<serde_json::Value>(manifest)
                .map_err(|error| error.to_string())?
                .get("id")
                .and_then(serde_json::Value::as_str)
                != Some(id)
        {
            return Err("开发插件登记的 ID 无效或与运行清单不一致。".into());
        }
        let transaction = self
            .connection
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let existing_hash: Option<String> = transaction
            .query_row(
                "SELECT package_hash FROM plugins WHERE id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        if existing_hash.is_some_and(|existing| existing != package_hash) {
            return Err("生成的开发插件 ID 已被其他插件占用，现有插件和数据已保留。".into());
        }
        let marker = format!("migration:development-id-v2:{id}");
        let migrated_hash: Option<String> = transaction
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [&marker],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        if migrated_hash
            .as_deref()
            .is_some_and(|hash| hash != package_hash)
        {
            return Err("开发数据迁移标记与项目来源不一致，请检查项目登记。".into());
        }
        let legacy_owned = match legacy_id {
            Some(legacy) => transaction
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM plugins WHERE id=?1 AND package_hash=?2)",
                    params![legacy, package_hash],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|error| error.to_string())?,
            None => false,
        };
        let copy_legacy = legacy_owned && migrated_hash.is_none();
        if copy_legacy {
            let legacy = legacy_id.expect("owned legacy registration has an ID");
            transaction
                .execute(
                    "INSERT OR IGNORE INTO plugin_storage(plugin_id,key,value)
                     SELECT ?1,key,value FROM plugin_storage WHERE plugin_id=?2",
                    params![id, legacy],
                )
                .map_err(|error| error.to_string())?;
            for prefix in [
                "plugin-window-size:",
                "window-size:plugin:",
                "plugin-window-position:",
            ] {
                transaction
                    .execute(
                        "INSERT OR IGNORE INTO preferences(key,value)
                         SELECT ?1,value FROM preferences WHERE key=?2",
                        params![format!("{prefix}{id}"), format!("{prefix}{legacy}")],
                    )
                    .map_err(|error| error.to_string())?;
            }
            let source_prefix = format!("plugin:{legacy}/");
            let target_prefix = format!("plugin:{id}/");
            transaction
                .execute(
                    "INSERT OR IGNORE INTO entry_state(id,hidden,aliases)
                     SELECT ?1 || substr(id,length(?2)+1),hidden,aliases FROM entry_state
                     WHERE substr(id,1,length(?2))=?2",
                    params![target_prefix, source_prefix],
                )
                .map_err(|error| error.to_string())?;
            transaction
                .execute(
                    "INSERT OR IGNORE INTO usage(id,last_used,count)
                     SELECT ?1 || substr(id,length(?2)+1),last_used,count FROM usage
                     WHERE substr(id,1,length(?2))=?2",
                    params![target_prefix, source_prefix],
                )
                .map_err(|error| error.to_string())?;
            transaction
                .execute(
                    "INSERT OR IGNORE INTO plugin_data_backups(id,plugin_id,version,created_at,data)
                     SELECT id || ':development:' || ?1,?1,version,created_at,data
                     FROM plugin_data_backups WHERE plugin_id=?2",
                    params![id, legacy],
                )
                .map_err(|error| error.to_string())?;
        }
        transaction
            .execute(
                "INSERT INTO plugins(id,manifest,package_hash,enabled,permissions,installed_at)
                 VALUES (?1,?2,?3,1,?4,?5)
                 ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest,
                    package_hash=excluded.package_hash,enabled=1,
                    permissions=excluded.permissions,installed_at=excluded.installed_at",
                params![
                    id,
                    manifest,
                    package_hash,
                    serde_json::to_string(permissions).map_err(|error| error.to_string())?,
                    crate::model::now_millis()
                ],
            )
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "INSERT OR IGNORE INTO preferences(key,value) VALUES (?1,?2)",
                params![marker, package_hash],
            )
            .map_err(|error| error.to_string())?;
        if legacy_owned {
            transaction
                .execute(
                    "DELETE FROM plugins WHERE id=?1 AND package_hash=?2",
                    params![legacy_id, package_hash],
                )
                .map_err(|error| error.to_string())?;
        }
        persist(copy_legacy)?;
        transaction.commit().map_err(|error| error.to_string())
    }

    /// Remove a local development registration while retaining its data.
    /// Matching the source identity prevents removing a release installation.
    pub fn detach_development_plugin(&self, id: &str, expected_hash: &str) -> Result<(), String> {
        self.connection
            .execute(
                "DELETE FROM plugins WHERE id=?1 AND package_hash=?2",
                params![id, expected_hash],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn remove_plugin(&self, id: &str) -> Result<(), String> {
        let mut shortcuts = self.plugin_shortcuts()?;
        shortcuts.retain(|binding| binding.plugin_id != id);
        let shortcuts = serde_json::to_string(&shortcuts).map_err(|error| error.to_string())?;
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
        transaction
            .execute("DELETE FROM plugin_sources WHERE plugin_id=?1", [id])
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "INSERT OR REPLACE INTO preferences (key, value) VALUES ('plugin-command-shortcuts', ?1)",
                [shortcuts],
            )
            .map_err(|error| error.to_string())?;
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

    pub fn plugin_storage_keys(
        &self,
        plugin_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<(Vec<String>, u64), String> {
        let total = self
            .connection
            .query_row(
                "SELECT COUNT(*) FROM plugin_storage WHERE plugin_id=?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT key FROM plugin_storage WHERE plugin_id=?1 ORDER BY key LIMIT ?2 OFFSET ?3",
            )
            .map_err(|error| error.to_string())?;
        let keys = statement
            .query_map(params![plugin_id, limit as u64, offset as u64], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<String>, _>>()
            .map_err(|error| error.to_string())?;
        Ok((keys, total))
    }

    pub fn plugin_storage_has(&self, plugin_id: &str, key: &str) -> Result<bool, String> {
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM plugin_storage WHERE plugin_id=?1 AND key=?2)",
                params![plugin_id, key],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
    }

    pub fn plugin_storage_get_many(
        &self,
        plugin_id: &str,
        keys: &[String],
    ) -> Result<Vec<(String, String)>, String> {
        use rusqlite::OptionalExtension;
        let mut statement = self
            .connection
            .prepare("SELECT value FROM plugin_storage WHERE plugin_id=?1 AND key=?2")
            .map_err(|error| error.to_string())?;
        let mut values = Vec::new();
        for key in keys {
            let value: Option<String> = statement
                .query_row(params![plugin_id, key], |row| row.get(0))
                .optional()
                .map_err(|error| error.to_string())?;
            if let Some(value) = value {
                values.push((key.clone(), value));
            }
        }
        Ok(values)
    }

    pub fn plugin_storage_usage(&self, plugin_id: &str) -> Result<(u64, u64), String> {
        self.connection
            .query_row(
                "SELECT COALESCE(SUM(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))), 0), COUNT(*) FROM plugin_storage WHERE plugin_id=?1",
                [plugin_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|error| error.to_string())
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
