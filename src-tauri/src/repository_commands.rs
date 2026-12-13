//! Host-only repository commands. Network discovery never executes plugin code;
//! online installs share the same reviewed installer as local archives.
use crate::{error, host, plugin, plugin_repository as repository, storage::Database, AppState};
use serde::Serialize;
use std::sync::Arc;
use tauri::{Emitter, Manager, State, WebviewWindow};

const MAX_REPOSITORIES: usize = 20;

pub(crate) fn requires_source_confirmation(
    installed: bool,
    previous: Option<&str>,
    next: &str,
) -> bool {
    installed && previous != Some(next)
}

pub(crate) fn cached_candidate(
    database: &Database,
    url: &str,
    plugin_id: &str,
    expected_hash: &str,
) -> Result<repository::RepositoryCandidate, String> {
    let canonical = repository::Repository::parse(url)?;
    database
        .plugin_repositories()?
        .into_iter()
        .find(|snapshot| snapshot.repository.url == canonical.url)
        .ok_or("此仓库尚未订阅，或已被移除，请重新添加。")?
        .plugins
        .into_iter()
        .find(|candidate| {
            candidate.manifest.id == plugin_id && candidate.package_hash == expected_hash
        })
        .ok_or_else(|| "仓库中的插件版本已变化，请重新检查后安装。".into())
}

#[tauri::command]
pub(crate) fn list_plugin_repositories(
    window: WebviewWindow,
    state: State<AppState>,
) -> Result<Vec<repository::RepositorySnapshot>, String> {
    host(&window)?;
    let mut snapshots = state
        .database
        .lock()
        .map_err(error)?
        .plugin_repositories()?;
    for snapshot in &mut snapshots {
        snapshot.refresh_compatibility(env!("CARGO_PKG_VERSION"));
    }
    Ok(snapshots)
}

#[tauri::command]
pub(crate) fn list_plugin_sources(
    window: WebviewWindow,
    state: State<AppState>,
) -> Result<std::collections::HashMap<String, String>, String> {
    host(&window)?;
    state.database.lock().map_err(error)?.plugin_sources()
}

struct RefreshGuard {
    app: tauri::AppHandle,
    url: String,
}

impl Drop for RefreshGuard {
    fn drop(&mut self) {
        if let Ok(mut running) = self
            .app
            .state::<AppState>()
            .plugin_repository_refreshes
            .lock()
        {
            running.remove(&self.url);
        }
    }
}

#[tauri::command]
pub(crate) async fn refresh_plugin_repository(
    app: tauri::AppHandle,
    window: WebviewWindow,
    repository_url: String,
    job_id: String,
) -> Result<repository::RepositorySnapshot, String> {
    host(&window)?;
    let location = repository::Repository::parse(&repository_url)?;
    let state = app.state::<AppState>();
    {
        let mut running = state.plugin_repository_refreshes.lock().map_err(error)?;
        if !running.insert(location.url.clone()) {
            return Err("此仓库正在检查更新，请稍候。".into());
        }
    }
    let _refresh = RefreshGuard {
        app: app.clone(),
        url: location.url.clone(),
    };
    let previous = {
        let database = state.database.lock().map_err(error)?;
        let snapshots = database.plugin_repositories()?;
        let previous = snapshots
            .iter()
            .find(|item| item.repository.url == location.url)
            .cloned();
        if previous.is_none() {
            if snapshots.len() >= MAX_REPOSITORIES {
                return Err("最多可订阅 20 个插件仓库，请先移除不再需要的仓库。".into());
            }
            database
                .save_plugin_repository(&repository::RepositorySnapshot::empty(location.clone()))?;
        }
        previous
    };
    let reporter = app.clone();
    let job = state.plugin_repository_jobs.start(
        job_id,
        Arc::new(move |progress| {
            let _ = reporter.emit("plugin-repository-progress", progress);
        }),
    )?;
    let result = repository::scan(
        &location,
        previous.as_ref(),
        &state.plugin_repository_directory,
        env!("CARGO_PKG_VERSION"),
        &job,
    )
    .await;
    match result {
        Ok(snapshot) => {
            state
                .database
                .lock()
                .map_err(error)?
                .save_plugin_repository(&snapshot)?;
            let _ = app.emit("plugin-repositories-changed", ());
            Ok(snapshot)
        }
        Err(message) => {
            let mut snapshot =
                previous.unwrap_or_else(|| repository::RepositorySnapshot::empty(location));
            snapshot.last_error = Some(message.clone());
            state
                .database
                .lock()
                .map_err(error)?
                .save_plugin_repository(&snapshot)?;
            let _ = app.emit("plugin-repositories-changed", ());
            Err(message)
        }
    }
}

#[tauri::command]
pub(crate) fn remove_plugin_repository(
    app: tauri::AppHandle,
    window: WebviewWindow,
    repository_url: String,
) -> Result<(), String> {
    host(&window)?;
    let location = repository::Repository::parse(&repository_url)?;
    let state = app.state::<AppState>();
    let running = state.plugin_repository_refreshes.lock().map_err(error)?;
    if running.contains(&location.url) {
        return Err("请先取消或等待此仓库的更新检查，再移除订阅。".into());
    }
    state
        .database
        .lock()
        .map_err(error)?
        .remove_plugin_repository(&location.url)?;
    let _ = app.emit("plugin-repositories-changed", ());
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepositoryInspection {
    inspected: plugin::InspectedPackage,
    repository_url: String,
    previous_source: Option<String>,
    requires_source_confirmation: bool,
    checksum_verified: bool,
    release_url: String,
    release_notes: String,
}

#[tauri::command]
pub(crate) async fn inspect_repository_plugin(
    app: tauri::AppHandle,
    window: WebviewWindow,
    repository_url: String,
    plugin_id: String,
    expected_hash: String,
    job_id: String,
) -> Result<RepositoryInspection, String> {
    host(&window)?;
    let location = repository::Repository::parse(&repository_url)?;
    let state = app.state::<AppState>();
    let candidate = {
        let database = state.database.lock().map_err(error)?;
        cached_candidate(&database, &location.url, &plugin_id, &expected_hash)?
    };
    let reporter = app.clone();
    let job = state.plugin_repository_jobs.start(
        job_id,
        Arc::new(move |progress| {
            let _ = reporter.emit("plugin-repository-progress", progress);
        }),
    )?;
    let bytes = repository::prepare(
        &candidate,
        &location,
        &state.plugin_repository_directory,
        &job,
    )
    .await?;
    let mut inspected = plugin::inspect(&bytes, env!("CARGO_PKG_VERSION"))?;
    if inspected.manifest.id != plugin_id
        || inspected.manifest.version != candidate.manifest.version
        || inspected.package_hash != expected_hash
    {
        return Err("下载的安装包与仓库检查结果不一致，请重新检查仓库。".into());
    }
    let database = state.database.lock().map_err(error)?;
    let previous_source = database.plugin_sources()?.remove(&plugin_id);
    let existing = database.plugin(&plugin_id)?;
    let requires_source_confirmation = requires_source_confirmation(
        existing.is_some(),
        previous_source.as_deref(),
        &location.url,
    );
    if let Some(row) = existing {
        let old: plugin::ManifestV1 = serde_json::from_str(&row.manifest).map_err(error)?;
        inspected.existing = Some(plugin::ExistingPackage {
            version: old.version,
            package_hash: row.package_hash,
            granted_permissions: serde_json::from_str(&row.permissions).map_err(error)?,
        });
    }
    Ok(RepositoryInspection {
        inspected,
        repository_url: location.url,
        previous_source,
        requires_source_confirmation,
        checksum_verified: candidate.checksum_verified,
        release_url: candidate.release_url,
        release_notes: candidate.release_notes,
    })
}

#[tauri::command]
pub(crate) async fn install_repository_plugin(
    app: tauri::AppHandle,
    window: WebviewWindow,
    repository_url: String,
    plugin_id: String,
    expected_hash: String,
    granted_permissions: Vec<String>,
    allow_downgrade: Option<bool>,
    dev_reinstall: Option<bool>,
    reset_data: Option<bool>,
    confirm_source_change: Option<bool>,
) -> Result<plugin::PluginDescriptor, String> {
    host(&window)?;
    let location = repository::Repository::parse(&repository_url)?;
    let state = app.state::<AppState>();
    {
        let database = state.database.lock().map_err(error)?;
        cached_candidate(&database, &location.url, &plugin_id, &expected_hash)?;
    }
    let bytes = repository::read_cached(&state.plugin_repository_directory, &expected_hash)?;
    let package = plugin::validate_package(&bytes, env!("CARGO_PKG_VERSION"))?;
    if package.manifest.id != plugin_id || package.package_hash != expected_hash {
        return Err("暂存插件包身份不一致，请重新检查。".into());
    }
    crate::install_plugin_bytes(
        app,
        &bytes,
        expected_hash,
        granted_permissions,
        allow_downgrade,
        dev_reinstall,
        reset_data,
        Some(&location.url),
        confirm_source_change.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub(crate) fn cancel_plugin_repository_task(
    window: WebviewWindow,
    state: State<AppState>,
    job_id: String,
) -> Result<(), String> {
    host(&window)?;
    state.plugin_repository_jobs.cancel(&job_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_and_cross_repository_updates_require_explicit_source_confirmation() {
        let official = "https://gitee.com/author/plugins";
        assert!(!requires_source_confirmation(false, None, official));
        assert!(requires_source_confirmation(true, None, official));
        assert!(requires_source_confirmation(
            true,
            Some("https://github.com/someone/plugins"),
            official
        ));
        assert!(!requires_source_confirmation(
            true,
            Some(official),
            official
        ));
    }

    #[test]
    fn removed_or_refreshed_repository_cannot_install_stale_candidate() {
        let database = Database::open(std::path::Path::new(":memory:")).unwrap();
        let repository = repository::Repository::parse("https://gitee.com/author/plugins").unwrap();
        assert!(cached_candidate(
            &database,
            &repository.url,
            "dev.test.plugin",
            &"a".repeat(64)
        )
        .is_err());
        database
            .save_plugin_repository(&repository::RepositorySnapshot::empty(repository.clone()))
            .unwrap();
        assert!(cached_candidate(
            &database,
            &repository.url,
            "dev.test.plugin",
            &"a".repeat(64)
        )
        .is_err());
    }
}
