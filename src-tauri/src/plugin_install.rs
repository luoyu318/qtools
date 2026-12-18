//! Recoverable filesystem/database installation. A journal is durable before
//! either directory is renamed; the database package hash decides recovery.
use crate::{plugin, storage::Database};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    plugin_id: String,
    package_hash: String,
    previous_hash: Option<String>,
    stage: String,
    backup: String,
}

pub struct Install {
    root: PathBuf,
    journal: Journal,
    journal_path: PathBuf,
}

fn safe_directory(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err("插件安装目录包含重解析点。".into());
                }
            }
            if !meta.is_dir() || meta.file_type().is_symlink() {
                return Err("插件安装路径不是普通目录。".into());
            }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

fn remove_directory(path: &Path) -> Result<(), String> {
    if safe_directory(path)? {
        fs::remove_dir_all(path).map_err(|e| format!("无法清理插件暂存目录：{e}"))?;
    }
    Ok(())
}

fn rename_with_retry(source: &Path, destination: &Path) -> Result<(), String> {
    let mut last = None;
    for attempt in 0..25 {
        match fs::rename(source, destination) {
            Ok(()) => return Ok(()),
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32 | 33)) && attempt < 24 => {
                last = Some(error);
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(last.map_or_else(
        || "系统暂时锁定了插件文件。".into(),
        |error| error.to_string(),
    ))
}

fn copy_staged_tree(stage: &Path, destination: &Path, package_hash: &str) -> Result<(), String> {
    fn copy_tree(source: &Path, target: &Path) -> Result<(), String> {
        for entry in fs::read_dir(source).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if entry.file_name() == ".qtools-package-sha256" {
                continue;
            }
            let source_path = entry.path();
            let target_path = target.join(entry.file_name());
            let metadata = fs::symlink_metadata(&source_path).map_err(|error| error.to_string())?;
            if metadata.file_type().is_symlink() {
                return Err("插件暂存区出现了符号链接。".into());
            }
            if metadata.is_dir() {
                fs::create_dir(&target_path).map_err(|error| error.to_string())?;
                copy_tree(&source_path, &target_path)?;
            } else if metadata.is_file() {
                let mut source_file =
                    fs::File::open(&source_path).map_err(|error| error.to_string())?;
                let mut target_file = fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&target_path)
                    .map_err(|error| error.to_string())?;
                std::io::copy(&mut source_file, &mut target_file)
                    .map_err(|error| error.to_string())?;
                target_file.sync_all().map_err(|error| error.to_string())?;
            } else {
                return Err("插件暂存区包含不支持的文件类型。".into());
            }
        }
        Ok(())
    }
    fs::create_dir(destination).map_err(|error| error.to_string())?;
    let mut marker = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(destination.join(".qtools-package-sha256"))
        .map_err(|error| error.to_string())?;
    marker
        .write_all(package_hash.as_bytes())
        .and_then(|_| marker.sync_all())
        .map_err(|error| error.to_string())?;
    drop(marker);
    copy_tree(stage, destination)
}

impl Install {
    pub fn prepare(
        package: &plugin::ValidatedPackage,
        root: &Path,
        previous_hash: Option<String>,
    ) -> Result<Self, String> {
        fs::create_dir_all(root).map_err(|e| e.to_string())?;
        safe_directory(root)?;
        let suffix = format!(
            "{}-{}",
            std::process::id(),
            plugin::make_session_id(crate::model::now_millis())
        );
        let journal = Journal {
            plugin_id: package.manifest.id.clone(),
            package_hash: package.package_hash.clone(),
            previous_hash,
            stage: format!(".stage-{suffix}"),
            backup: format!(".backup-{suffix}"),
        };
        let transaction = Self {
            root: root.to_owned(),
            journal_path: root.join(format!(".install-{}.json", package.manifest.id)),
            journal,
        };
        if transaction.journal_path.exists() {
            return Err("此插件存在待恢复的安装记录，请重启 Qtools 完成恢复后重试。".into());
        }
        let stage = root.join(&transaction.journal.stage);
        fs::create_dir(&stage).map_err(|e| e.to_string())?;
        let written = (|| {
            for (relative, source) in &package.files {
                plugin::validate_package_path(relative)?;
                if Path::new(relative)
                    .components()
                    .any(|c| !matches!(c, Component::Normal(_)))
                {
                    return Err("插件资源路径无效。".to_string());
                }
                let target = stage.join(relative);
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let metadata = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
                if !metadata.is_file() || metadata.file_type().is_symlink() {
                    return Err("插件解压资源不是普通文件。".to_string());
                }
                let mut source_file = fs::File::open(source).map_err(|e| e.to_string())?;
                let mut file = fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(target)
                    .map_err(|e| e.to_string())?;
                let copied =
                    std::io::copy(&mut source_file, &mut file).map_err(|e| e.to_string())?;
                if copied != metadata.len() || copied > plugin::MAX_FILE_BYTES {
                    return Err("插件解压资源大小异常。".to_string());
                }
                file.sync_all().map_err(|e| e.to_string())?;
                drop(file);
            }
            fs::write(stage.join(".qtools-package-sha256"), &package.package_hash)
                .map_err(|e| e.to_string())?;
            let mut journal_file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&transaction.journal_path)
                .map_err(|e| e.to_string())?;
            journal_file
                .write_all(&serde_json::to_vec(&transaction.journal).map_err(|e| e.to_string())?)
                .and_then(|_| journal_file.sync_all())
                .map_err(|e| e.to_string())?;
            let destination = root.join(&package.manifest.id);
            if safe_directory(&destination)? {
                rename_with_retry(&destination, &root.join(&transaction.journal.backup))
                    .map_err(|e| format!("无法暂存旧插件：{e}"))?;
            }
            copy_staged_tree(&stage, &destination, &package.package_hash).map_err(|e| {
                format!(
                    "无法写入插件版本（{} → {}）：{e}",
                    stage.display(),
                    destination.display()
                )
            })?;
            Ok(())
        })();
        if let Err(error) = written {
            let recovery = transaction.rollback();
            return Err(if let Err(recovery) = recovery {
                format!("{error}；恢复失败：{recovery}")
            } else {
                error
            });
        }
        Ok(transaction)
    }

    pub fn finish(&self) -> Result<(), String> {
        let destination = self.root.join(&self.journal.plugin_id);
        if fs::read_to_string(destination.join(".qtools-package-sha256"))
            .ok()
            .as_deref()
            != Some(&self.journal.package_hash)
        {
            return Err("插件安装目录与已提交数据库不一致，已保留恢复日志。".into());
        }
        remove_directory(&self.root.join(&self.journal.backup))?;
        remove_directory(&self.root.join(&self.journal.stage))?;
        match fs::remove_file(&self.journal_path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn rollback(&self) -> Result<(), String> {
        let destination = self.root.join(&self.journal.plugin_id);
        let backup = self.root.join(&self.journal.backup);
        if safe_directory(&backup)? {
            remove_directory(&destination)?;
            rename_with_retry(&backup, &destination)?;
        } else if self.journal.previous_hash.is_none() && safe_directory(&destination)? {
            // Never delete an unrelated directory when staging failed before swap.
            if fs::read_dir(&destination).is_ok_and(|mut entries| entries.next().is_none())
                || fs::read_to_string(destination.join(".qtools-package-sha256"))
                    .ok()
                    .as_deref()
                    == Some(&self.journal.package_hash)
            {
                remove_directory(&destination)?;
            }
        }
        remove_directory(&self.root.join(&self.journal.stage))?;
        if self.journal_path.exists() {
            fs::remove_file(&self.journal_path).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

pub fn recover(root: &Path, database: &Database) -> Result<(), String> {
    for item in fs::read_dir(root).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let name = item.file_name().to_string_lossy().into_owned();
        if !name.starts_with(".install-") || !name.ends_with(".json") {
            continue;
        }
        let metadata = fs::symlink_metadata(item.path()).map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 4096 {
            return Err("插件恢复日志状态异常。".into());
        }
        let journal: Journal =
            serde_json::from_slice(&fs::read(item.path()).map_err(|e| e.to_string())?)
                .map_err(|e| format!("插件恢复日志无效：{e}"))?;
        if !plugin::valid_plugin_id(&journal.plugin_id)
            || journal.package_hash.len() != 64
            || !journal.package_hash.bytes().all(|b| b.is_ascii_hexdigit())
            || !journal.stage.starts_with(".stage-")
            || !journal.backup.starts_with(".backup-")
            || [&journal.stage, &journal.backup].iter().any(|name| {
                name.len() > 128
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            })
        {
            return Err("插件恢复日志路径无效。".into());
        }
        let committed = database
            .plugin(&journal.plugin_id)?
            .is_some_and(|row| row.package_hash == journal.package_hash);
        let transaction = Install {
            root: root.to_owned(),
            journal,
            journal_path: item.path(),
        };
        if committed {
            transaction.finish()?;
        } else {
            transaction.rollback()?;
        }
    }
    Ok(())
}

pub fn compare_version(
    installed: Option<&crate::storage::PluginRow>,
    package: &plugin::ValidatedPackage,
    allow_downgrade: bool,
    dev_reinstall: bool,
) -> Result<(), String> {
    let Some(installed) = installed else {
        return Ok(());
    };
    let manifest: plugin::ManifestV1 =
        serde_json::from_str(&installed.manifest).map_err(|e| e.to_string())?;
    let old = semver::Version::parse(&manifest.version).map_err(|e| e.to_string())?;
    let new = semver::Version::parse(&package.manifest.version).map_err(|e| e.to_string())?;
    if old == new && installed.package_hash == package.package_hash {
        return Err("已安装相同版本和内容的插件。".into());
    }
    if old == new && !dev_reinstall {
        return Err("相同版本包含不同内容。请发布新版本，或明确选择开发重装。".into());
    }
    if new < old && !allow_downgrade {
        return Err(format!(
            "从 {old} 降级至 {new} 需要明确确认；旧版可能无法读取当前数据。"
        ));
    }
    Ok(())
}

pub fn check_data_compatibility(
    installed: Option<&crate::storage::PluginRow>,
    package: &plugin::ValidatedPackage,
    has_data: bool,
    reset_data: bool,
) -> Result<(), String> {
    if !has_data || reset_data {
        return Ok(());
    }
    if let Some(installed) = installed {
        let previous: plugin::ManifestV1 =
            serde_json::from_str(&installed.manifest).map_err(|error| error.to_string())?;
        if !package
            .manifest
            .accepts_data_version(previous.data_version())
        {
            return Err(format!("现有数据格式 v{} 与目标格式 v{} 不兼容。请使用兼容版本，或明确选择备份后重置插件数据。", previous.data_version(), package.manifest.data_version()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    fn fixture() -> (PathBuf, Database, plugin::ValidatedPackage) {
        let root = std::env::temp_dir().join(format!(
            "qtools-install-recovery-{}",
            plugin::make_session_id(crate::model::now_millis())
        ));
        fs::create_dir_all(&root).unwrap();
        let manifest: plugin::ManifestV1 = serde_json::from_str(r#"{"manifestVersion":2,"id":"dev.example.test","version":"1.0.0","name":"test","engines":{"qtools":"*"},"entry":"index.html","contributes":{"commands":[{"id":"test","title":"Test","keywords":["test"]}]}}"#).unwrap();
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("index.html"), b"new").unwrap();
        fs::create_dir_all(directory.path().join("backend/node_modules/pkg")).unwrap();
        fs::write(
            directory.path().join("backend/index.mjs"),
            b"export default 1",
        )
        .unwrap();
        fs::write(
            directory.path().join("backend/node_modules/pkg/index.js"),
            b"module.exports = 1",
        )
        .unwrap();
        let package = plugin::ValidatedPackage {
            manifest,
            package_hash: "a".repeat(64),
            files: HashMap::from([
                ("index.html".into(), directory.path().join("index.html")),
                (
                    "backend/index.mjs".into(),
                    directory.path().join("backend/index.mjs"),
                ),
                (
                    "backend/node_modules/pkg/index.js".into(),
                    directory.path().join("backend/node_modules/pkg/index.js"),
                ),
            ]),
            unpacked_bytes: 3 + 16 + 19,
            directory,
        };
        (
            root,
            Database::open(Path::new(":memory:")).unwrap(),
            package,
        )
    }
    #[test]
    fn crash_before_database_commit_restores_previous_directory() {
        let (root, db, package) = fixture();
        let old = root.join(&package.manifest.id);
        fs::create_dir(&old).unwrap();
        fs::write(old.join("index.html"), "old").unwrap();
        Install::prepare(&package, &root, Some("old-hash".into())).unwrap();
        assert_eq!(fs::read_to_string(old.join("index.html")).unwrap(), "new");
        recover(&root, &db).unwrap();
        assert_eq!(fs::read_to_string(old.join("index.html")).unwrap(), "old");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn crash_after_database_commit_finishes_new_install() {
        let (root, db, package) = fixture();
        Install::prepare(&package, &root, None).unwrap();
        db.install_plugin(
            &package.manifest.id,
            &serde_json::to_string(&package.manifest).unwrap(),
            &package.package_hash,
            &[],
        )
        .unwrap();
        recover(&root, &db).unwrap();
        assert_eq!(
            fs::read_to_string(root.join(&package.manifest.id).join("index.html")).unwrap(),
            "new"
        );
        assert_eq!(
            fs::read_to_string(root.join(&package.manifest.id).join("backend/index.mjs")).unwrap(),
            "export default 1"
        );
        assert_eq!(
            fs::read_to_string(
                root.join(&package.manifest.id)
                    .join("backend/node_modules/pkg/index.js")
            )
            .unwrap(),
            "module.exports = 1"
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_first_install_is_removed_and_recovery_rejects_untrusted_paths() {
        let (root, db, package) = fixture();
        Install::prepare(&package, &root, None).unwrap();
        recover(&root, &db).unwrap();
        assert!(!root.join(&package.manifest.id).exists());
        fs::write(root.join(".install-bad.json"), r#"{"pluginId":"dev.example.test","packageHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","previousHash":null,"stage":".stage-../../bad","backup":".backup-safe"}"#).unwrap();
        assert!(recover(&root, &db).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn same_version_bytes_and_downgrade_require_explicit_choices() {
        let (root, db, mut package) = fixture();
        db.install_plugin(
            &package.manifest.id,
            &serde_json::to_string(&package.manifest).unwrap(),
            &package.package_hash,
            &[],
        )
        .unwrap();
        let installed = db.plugin(&package.manifest.id).unwrap();
        assert!(compare_version(installed.as_ref(), &package, true, true).is_err());
        package.package_hash = "b".repeat(64);
        assert!(compare_version(installed.as_ref(), &package, false, false).is_err());
        assert!(compare_version(installed.as_ref(), &package, false, true).is_ok());
        package.manifest.version = "0.9.0".into();
        assert!(compare_version(installed.as_ref(), &package, false, true).is_err());
        assert!(compare_version(installed.as_ref(), &package, true, false).is_ok());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn install_rejects_unsafe_file_map_paths_before_writing_outside_stage() {
        let (root, _db, mut package) = fixture();
        package.files.insert(
            "../outside.txt".into(),
            package.directory.path().join("index.html"),
        );
        assert!(Install::prepare(&package, &root, None).is_err());
        assert!(!root.parent().unwrap().join("outside.txt").exists());
        assert!(fs::read_dir(&root).unwrap().next().is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incompatible_data_requires_explicit_reset_and_install_reset_can_restore_backup() {
        let (root, db, mut package) = fixture();
        db.install_plugin(
            &package.manifest.id,
            &serde_json::to_string(&package.manifest).unwrap(),
            &package.package_hash,
            &[],
        )
        .unwrap();
        db.plugin_storage_set(&package.manifest.id, "prefs", r#"{"old":true}"#)
            .unwrap();
        let installed = db.plugin(&package.manifest.id).unwrap();
        let backup = db
            .backup_plugin_data(&package.manifest.id, "1.0.0")
            .unwrap();
        package.manifest.data = Some(plugin::DataCompatibility {
            version: 2,
            compatible_versions: vec![],
        });
        assert!(check_data_compatibility(installed.as_ref(), &package, true, false).is_err());
        assert!(check_data_compatibility(installed.as_ref(), &package, false, false).is_ok());
        assert!(check_data_compatibility(installed.as_ref(), &package, true, true).is_ok());
        package
            .manifest
            .data
            .as_mut()
            .unwrap()
            .compatible_versions
            .push(1);
        assert!(check_data_compatibility(installed.as_ref(), &package, true, false).is_ok());
        db.install_plugin_data_policy(
            &package.manifest.id,
            &serde_json::to_string(&package.manifest).unwrap(),
            "new-hash",
            &[],
            true,
        )
        .unwrap();
        assert!(!db.plugin_has_data(&package.manifest.id).unwrap());
        db.restore_plugin_data_backup(&package.manifest.id, &backup)
            .unwrap();
        assert_eq!(
            db.plugin_storage_get(&package.manifest.id, "prefs")
                .unwrap()
                .as_deref(),
            Some(r#"{"old":true}"#)
        );
        fs::remove_dir_all(root).unwrap();
    }
}
