//! User-selected output files. Results include the selected path and a
//! session-scoped reference for optional host-managed writes.
use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use std::{fs::File, io::Write, path::Path};

const SAVE_PERMISSION: &str = "context.files.save";
const IDLE_MS: u64 = 5 * 60_000;

pub(super) struct SaveFile {
    plugin_id: String,
    package_hash: String,
    session_id: String,
    touched: u64,
    destination: PathBuf,
    initial: Option<String>,
    _guards: Vec<File>,
    auth: Vec<Authorization>,
}

pub(super) struct SaveTransfer {
    selected: SaveFile,
    file: Option<File>,
    temporary: PathBuf,
    bytes: u64,
}

impl Drop for SaveTransfer {
    fn drop(&mut self) {
        // Close our write handle first; removal then also works on platforms
        // that do not permit deleting an open file.
        self.file.take();
        let _ = fs::remove_file(&self.temporary);
    }
}

struct PickerGuard {
    host: PluginHost,
    session_id: String,
}

impl Drop for PickerGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.host.core.state.lock() {
            state.save_pickers.remove(&self.session_id);
        }
    }
}

struct PickerOptions {
    suggested_name: Option<String>,
    filters: Vec<(String, Vec<String>)>,
}

fn validate_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    !name.is_empty()
        && name.chars().count() <= 255
        && !name.chars().any(|character| {
            character.is_control()
                || ['/', '\\', ':', '<', '>', '"', '|', '?', '*'].contains(&character)
        })
        && !name.ends_with(['.', ' '])
        && !matches!(name, "." | "..")
        && !matches!(
            stem.as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
}

fn picker_options(params: &Value) -> Result<PickerOptions> {
    let object = params
        .as_object()
        .ok_or_else(|| PluginError::invalid("保存文件参数必须是对象。"))?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "suggestedName" | "filters" | "taskId"))
    {
        return Err(PluginError::invalid("保存文件包含不支持的字段。"));
    }
    let suggested_name = params
        .get("suggestedName")
        .map(|value| {
            value
                .as_str()
                .filter(|name| validate_name(name))
                .map(str::to_owned)
                .ok_or_else(|| PluginError::invalid("建议文件名必须是不含路径的普通文件名。"))
        })
        .transpose()?;
    let mut filters = Vec::new();
    if let Some(value) = params.get("filters") {
        let entries = value
            .as_array()
            .filter(|entries| entries.len() <= 8)
            .ok_or_else(|| PluginError::invalid("文件类型筛选最多为 8 项。"))?;
        for entry in entries {
            let entry = entry
                .as_object()
                .ok_or_else(|| PluginError::invalid("文件类型筛选格式无效。"))?;
            if entry
                .keys()
                .any(|key| !matches!(key.as_str(), "name" | "extensions"))
            {
                return Err(PluginError::invalid("文件类型筛选包含不支持的字段。"));
            }
            let name = entry
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| {
                    !name.trim().is_empty()
                        && name.chars().count() <= 64
                        && !name.chars().any(char::is_control)
                })
                .ok_or_else(|| PluginError::invalid("文件类型筛选名称无效。"))?;
            let extensions = entry
                .get("extensions")
                .and_then(Value::as_array)
                .filter(|extensions| !extensions.is_empty() && extensions.len() <= 16)
                .ok_or_else(|| PluginError::invalid("每种文件类型须提供 1–16 个扩展名。"))?;
            let extensions = extensions
                .iter()
                .map(|extension| {
                    extension
                        .as_str()
                        .filter(|extension| {
                            !extension.is_empty()
                                && extension.len() <= 16
                                && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
                        })
                        .map(str::to_ascii_lowercase)
                        .ok_or_else(|| PluginError::invalid("扩展名只能包含字母和数字，不含点号。"))
                })
                .collect::<Result<Vec<_>>>()?;
            filters.push((name.into(), extensions));
        }
    }
    Ok(PickerOptions {
        suggested_name,
        filters,
    })
}

fn check_owner(selected: &SaveFile, identity: &Identity) -> Result<()> {
    if selected.plugin_id != identity.plugin_id
        || selected.package_hash != identity.package_hash
        || selected.session_id != identity.session_id
    {
        return Err(PluginError::denied("保存文件引用不属于此插件会话。"));
    }
    if now().saturating_sub(selected.touched) > IDLE_MS {
        return Err(PluginError::new(
            "E_CONTEXT_EXPIRED",
            "保存文件引用已闲置超时。",
        ));
    }
    for auth in &selected.auth {
        auth.check()?;
    }
    Ok(())
}

fn session_active(state: &HostState, session_id: &str) -> Result<()> {
    if state.ended_sessions.contains(session_id) {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
    }
    if state.suspended_sessions.contains(session_id) {
        return Err(PluginError::new("E_SUSPENDED", "插件会话已暂停。"));
    }
    Ok(())
}

impl PluginHost {
    /// Displays an OS save dialog and returns its path and a session-scoped target.
    /// It must run on a blocking worker, like the existing input file picker.
    pub fn save_file(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let options = picker_options(params)?;
        let auth = self.authorize(identity, SAVE_PERMISSION, params)?;
        let task = self.begin_task(identity, "context.saveFile", params)?;
        let _picker = {
            let mut state = self
                .core
                .state
                .lock()
                .map_err(|_| PluginError::new("E_INTERNAL", "保存文件选择器不可用。"))?;
            if !state.save_pickers.insert(identity.session_id.clone()) {
                return Err(PluginError::new(
                    "E_RATE_LIMITED",
                    "请先完成当前保存位置选择。",
                ));
            }
            PickerGuard {
                host: self.clone(),
                session_id: identity.session_id.clone(),
            }
        };
        task.check()?;
        let mut picker = rfd::FileDialog::new()
            .set_title(format!("Qtools：保存 {} 生成的文件", identity.plugin_id));
        if let Some(name) = options.suggested_name {
            picker = picker.set_file_name(name);
        }
        for (name, extensions) in options.filters {
            picker = picker.add_filter(name, &extensions);
        }
        let selected = picker.save_file();
        task.check()?;
        auth.check()?;
        selected.map_or(Ok(Value::Null), |path| {
            self.select_save_path(identity, &path, auth)
        })
    }

    fn select_save_path(
        &self,
        identity: &Identity,
        path: &Path,
        authorization: Authorization,
    ) -> Result<Value> {
        let raw = files::display_path(path);
        let mut auth = self.check_network_path(identity, &raw)?;
        auth.push(authorization);
        let mut checked = files::checked_path(&self.core, &raw, true)?;
        if checked
            .file
            .as_ref()
            .is_some_and(|file| file.metadata().is_ok_and(|metadata| metadata.is_dir()))
        {
            return Err(PluginError::invalid("保存目标必须是文件，不能覆盖目录。"));
        }
        let name = checked
            .path
            .file_name()
            .ok_or_else(|| PluginError::invalid("保存文件名无效。"))?
            .to_string_lossy()
            .into_owned();
        // Let other programs continue using the original file while the plugin
        // produces its output; commit compares the captured version again.
        checked.file.take();
        let reference = format!("save-file-{}", token()?);
        let destination_path = files::display_path(&checked.path);
        let selected = SaveFile {
            plugin_id: identity.plugin_id.clone(),
            package_hash: identity.package_hash.clone(),
            session_id: identity.session_id.clone(),
            touched: now(),
            destination: checked.path,
            initial: checked.version,
            _guards: checked.guards,
            auth,
        };
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "保存文件引用不可用。"))?;
        session_active(&state, &identity.session_id)?;
        for auth in &selected.auth {
            auth.check_locked(&state)?;
        }
        if state
            .save_files
            .values()
            .filter(|file| file.session_id == identity.session_id)
            .count()
            >= MAX_ACTIVE
        {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "保存文件引用超过会话限制。",
            ));
        }
        state.save_files.insert(reference.clone(), selected);
        Ok(json!({"ref":reference,"name":name,"path":destination_path}))
    }

    pub fn save_write_begin(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let reference = string(params, "ref")?;
        let mut selected = {
            let mut state = self
                .core
                .state
                .lock()
                .map_err(|_| PluginError::new("E_INTERNAL", "保存文件引用不可用。"))?;
            session_active(&state, &identity.session_id)?;
            let selected = state.save_files.get(reference).ok_or_else(|| {
                PluginError::new("E_CONTEXT_EXPIRED", "保存文件引用已结束或不存在。")
            })?;
            if selected.plugin_id != identity.plugin_id
                || selected.package_hash != identity.package_hash
                || selected.session_id != identity.session_id
            {
                return Err(PluginError::denied("不能使用其他插件会话的保存文件引用。"));
            }
            state.save_files.remove(reference).unwrap()
        };
        check_owner(&selected, identity)?;
        let current = files::checked_path(
            &self.core,
            &files::display_path(&selected.destination),
            true,
        )?;
        if current.version != selected.initial {
            return Err(PluginError::new(
                "E_CONFLICT",
                "保存目标在选择后发生变化，请重新选择保存位置。",
            ));
        }
        drop(current);
        let temporary = selected
            .destination
            .parent()
            .ok_or_else(|| PluginError::invalid("保存目标的父目录无效。"))?
            .join(format!(".qtools-save-{}.tmp", token()?));
        let file = files::private_file(&temporary)?;
        selected.touched = now();
        let id = format!("save-transfer-{}", token()?);
        self.put_save_transfer(
            id.clone(),
            SaveTransfer {
                selected,
                file: Some(file),
                temporary,
                bytes: 0,
            },
        )?;
        Ok(json!({"transferId":id}))
    }

    pub fn save_write_chunk(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let mut transfer = self.take_save_transfer(identity, string(params, "transferId")?)?;
        let encoded = string(params, "data")?;
        if encoded.len() > CHUNK_BYTES.div_ceil(3) * 4 {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "保存文件分块不能超过 64 KiB。",
            ));
        }
        let bytes = BASE64
            .decode(encoded)
            .map_err(|_| PluginError::invalid("保存文件分块编码无效。"))?;
        if bytes.len() > CHUNK_BYTES {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "保存文件分块不能超过 64 KiB。",
            ));
        }
        if transfer.bytes.saturating_add(bytes.len() as u64) > MAX_TRANSFER_BYTES {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "单次保存文件不能超过 256 MiB。",
            ));
        }
        transfer
            .file
            .as_mut()
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "保存文件传输已结束。"))?
            .write_all(&bytes)
            .map_err(PluginError::io)?;
        transfer.bytes += bytes.len() as u64;
        let total = transfer.bytes;
        self.put_save_transfer(string(params, "transferId")?.into(), transfer)?;
        Ok(json!({"bytesWritten":total}))
    }

    pub fn save_write_commit(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let mut transfer = self.take_save_transfer(identity, string(params, "transferId")?)?;
        transfer
            .file
            .as_mut()
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "保存文件传输已结束。"))?
            .sync_all()
            .map_err(PluginError::io)?;
        let current = files::checked_path(
            &self.core,
            &files::display_path(&transfer.selected.destination),
            true,
        )?;
        if current.version != transfer.selected.initial {
            return Err(PluginError::new(
                "E_CONFLICT",
                "保存目标在写入期间发生变化，已保留原文件。",
            ));
        }
        drop(current);
        check_owner(&transfer.selected, identity)?;
        transfer.file.take();
        if transfer.selected.initial.is_none() {
            // Unlike replacement, a new file must never clobber an entry that
            // appeared after the version check.
            install_new_file(&transfer.temporary, &transfer.selected.destination)?;
        } else {
            files::replace_file(&transfer.temporary, &transfer.selected.destination)?;
        }
        Ok(json!({"bytesWritten":transfer.bytes}))
    }

    pub fn save_write_abort(&self, identity: &Identity, params: &Value) -> Result<Value> {
        // Idempotent cleanup is useful after a cancelled/failed SDK operation.
        let id = string(params, "transferId")?;
        let transfer = {
            let mut state = self
                .core
                .state
                .lock()
                .map_err(|_| PluginError::new("E_INTERNAL", "保存文件传输不可用。"))?;
            if let Some(transfer) = state.save_transfers.get(id) {
                if transfer.selected.plugin_id != identity.plugin_id
                    || transfer.selected.session_id != identity.session_id
                    || transfer.selected.package_hash != identity.package_hash
                {
                    return Err(PluginError::denied("不能取消其他插件会话的保存传输。"));
                }
            }
            state.save_transfers.remove(id)
        };
        drop(transfer);
        Ok(Value::Null)
    }

    fn put_save_transfer(&self, id: String, transfer: SaveTransfer) -> Result<()> {
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "保存文件传输不可用。"))?;
        session_active(&state, &transfer.selected.session_id)?;
        for auth in &transfer.selected.auth {
            auth.check_locked(&state)?;
        }
        if state
            .save_transfers
            .values()
            .filter(|other| other.selected.session_id == transfer.selected.session_id)
            .count()
            >= MAX_ACTIVE
        {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "保存文件传输超过会话限制。",
            ));
        }
        state.save_transfers.insert(id, transfer);
        Ok(())
    }

    fn take_save_transfer(&self, identity: &Identity, id: &str) -> Result<SaveTransfer> {
        let mut transfer = {
            let mut state = self
                .core
                .state
                .lock()
                .map_err(|_| PluginError::new("E_INTERNAL", "保存文件传输不可用。"))?;
            session_active(&state, &identity.session_id)?;
            let transfer = state.save_transfers.get(id).ok_or_else(|| {
                PluginError::new("E_CONTEXT_EXPIRED", "保存文件传输已结束或不存在。")
            })?;
            if transfer.selected.plugin_id != identity.plugin_id
                || transfer.selected.session_id != identity.session_id
                || transfer.selected.package_hash != identity.package_hash
            {
                return Err(PluginError::denied("不能访问其他插件会话的保存传输。"));
            }
            state.save_transfers.remove(id).unwrap()
        };
        check_owner(&transfer.selected, identity)?;
        transfer.selected.touched = now();
        Ok(transfer)
    }

    /// Lifecycle methods call this after releasing the main broker state lock.
    /// Dropping leases while the lock is held would deadlock authorization cleanup.
    pub(super) fn cleanup_save_files(&self, plugin_id: Option<&str>, session_id: Option<&str>) {
        let Ok(mut state) = self.core.state.lock() else {
            return;
        };
        let should_remove = |selected: &SaveFile| {
            plugin_id.is_some_and(|id| id == selected.plugin_id)
                || session_id.is_some_and(|id| id == selected.session_id)
                || now().saturating_sub(selected.touched) > IDLE_MS
                || selected
                    .auth
                    .iter()
                    .any(|auth| auth.check_locked(&state).is_err())
        };
        let refs: Vec<_> = state
            .save_files
            .iter()
            .filter(|(_, selected)| should_remove(selected))
            .map(|(id, _)| id.clone())
            .collect();
        let transfers: Vec<_> = state
            .save_transfers
            .iter()
            .filter(|(_, transfer)| should_remove(&transfer.selected))
            .map(|(id, _)| id.clone())
            .collect();
        let files: Vec<_> = refs
            .iter()
            .filter_map(|id| state.save_files.remove(id))
            .collect();
        let transfers: Vec<_> = transfers
            .iter()
            .filter_map(|id| state.save_transfers.remove(id))
            .collect();
        drop(state);
        drop(files);
        drop(transfers);
    }
}

fn install_new_file(source: &Path, destination: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            core::PCWSTR,
            Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH},
        };
        let source: Vec<_> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<_> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(destination.as_ptr()),
                MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|error| {
            if matches!(error.code().0 as u32 & 0xffff, 80 | 183) {
                PluginError::new("E_CONFLICT", "保存目标已存在，未覆盖。")
            } else {
                PluginError::io(error)
            }
        })
    }
    #[cfg(not(windows))]
    {
        // Both files are in the same verified parent directory. Creating a link
        // publishes the completed bytes atomically and fails if the name exists.
        fs::hard_link(source, destination).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                PluginError::new("E_CONFLICT", "保存目标已存在，未覆盖。")
            } else {
                PluginError::io(error)
            }
        })?;
        fs::remove_file(source).map_err(PluginError::io)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_options_accept_sdk_task_ids_and_valid_filters() {
        let options = picker_options(&json!({
            "suggestedName": "report.txt",
            "filters": [{"name": "Text files", "extensions": ["txt", "log"]}],
            "taskId": "save-task-1"
        }))
        .unwrap();

        assert_eq!(options.suggested_name.as_deref(), Some("report.txt"));
        assert_eq!(
            options.filters,
            vec![("Text files".into(), vec!["txt".into(), "log".into()])]
        );
    }

    #[test]
    fn picker_options_reject_unknown_top_level_and_filter_fields() {
        for params in [
            json!({"unexpected": true}),
            json!({"suggestedName": "report.txt", "taskId": "task", "grantId": "grant"}),
            json!({"filters": [{"name": "Text", "extensions": ["txt"], "unexpected": true}]}),
        ] {
            assert!(picker_options(&params).is_err(), "accepted: {params}");
        }
    }

    fn identity(session_id: String) -> Identity {
        Identity {
            plugin_id: "dev.test.save".into(),
            package_hash: "a".repeat(64),
            session_id,
            declared_permissions: vec!["context.files.save".into()],
        }
    }

    struct SaveFixture {
        root: PathBuf,
        output: PathBuf,
        host: PluginHost,
        caller: Identity,
        grant_id: String,
    }

    impl SaveFixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("qtools-save-broker-{}", token().unwrap()));
            let control = root.join("control");
            let output = root.join("output");
            fs::create_dir_all(&control).unwrap();
            fs::create_dir(&output).unwrap();
            let host = PluginHost::new(control.clone(), vec![control]).unwrap();
            let caller = identity(token().unwrap());
            let grant = host
                .grant(
                    &caller,
                    GrantSpec {
                        permission: SAVE_PERMISSION.into(),
                        scope: json!({}),
                        lifetime: "session".into(),
                        expires_at: None,
                    },
                )
                .unwrap();
            Self {
                root,
                output,
                host,
                caller,
                grant_id: grant.grant_id,
            }
        }

        fn select(&self, path: &Path) -> Result<Value> {
            let authorization =
                self.host
                    .authorize_grant(&self.caller, SAVE_PERMISSION, &self.grant_id)?;
            self.host
                .select_save_path(&self.caller, path, authorization)
        }

        fn begin(&self, reference: &Value) -> Value {
            self.host
                .save_write_begin(&self.caller, &json!({"ref": reference["ref"]}))
                .unwrap()
        }

        fn chunk(&self, transfer: &Value, data: &[u8]) -> Value {
            self.host
                .save_write_chunk(
                    &self.caller,
                    &json!({"transferId": transfer["transferId"], "data": BASE64.encode(data)}),
                )
                .unwrap()
        }

        fn temporary(&self, transfer: &Value) -> PathBuf {
            self.host.core.state.lock().unwrap().save_transfers
                [transfer["transferId"].as_str().unwrap()]
            .temporary
            .clone()
        }

        fn assert_no_temporary_files(&self) {
            let temporary: Vec<_> = fs::read_dir(&self.output)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .filter(|name| name.to_string_lossy().starts_with(".qtools-save-"))
                .collect();
            assert!(
                temporary.is_empty(),
                "incomplete output leaked: {temporary:?}"
            );
        }
    }

    impl Drop for SaveFixture {
        fn drop(&mut self) {
            self.host.end_session(&self.caller.session_id);
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn new_save_publishes_complete_binary_output_only_on_commit() {
        let fixture = SaveFixture::new();
        let destination = fixture.output.join("generated.bin");
        let reference = fixture.select(&destination).unwrap();
        assert_eq!(reference["name"], "generated.bin");
        assert_eq!(reference["path"], files::display_path(&destination));
        let transfer = fixture.begin(&reference);
        let temporary = fixture.temporary(&transfer);
        let mut expected = vec![0xab; CHUNK_BYTES];
        assert_eq!(
            fixture.chunk(&transfer, &expected)["bytesWritten"],
            CHUNK_BYTES
        );
        expected.extend_from_slice(b"\x00done\xff");
        assert_eq!(
            fixture.chunk(&transfer, b"\x00done\xff")["bytesWritten"],
            expected.len()
        );
        assert!(!destination.exists(), "partial bytes must stay private");
        assert!(temporary.exists());
        assert_eq!(
            fixture
                .host
                .save_write_begin(&fixture.caller, &json!({"ref": reference["ref"]}))
                .unwrap_err()
                .code,
            "E_CONTEXT_EXPIRED"
        );

        let result = fixture
            .host
            .save_write_commit(&fixture.caller, &transfer)
            .unwrap();
        assert_eq!(result["bytesWritten"], expected.len());
        assert_eq!(fs::read(&destination).unwrap(), expected);
        assert!(!temporary.exists());
        assert_eq!(
            fixture
                .host
                .save_write_commit(&fixture.caller, &transfer)
                .unwrap_err()
                .code,
            "E_CONTEXT_EXPIRED"
        );
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn overwriting_a_selected_file_preserves_original_until_commit() {
        let fixture = SaveFixture::new();
        let destination = fixture.output.join("existing.txt");
        fs::write(&destination, b"original content").unwrap();
        let transfer = fixture.begin(&fixture.select(&destination).unwrap());
        fixture.chunk(&transfer, b"replacement");
        assert_eq!(fs::read(&destination).unwrap(), b"original content");

        fixture
            .host
            .save_write_commit(&fixture.caller, &transfer)
            .unwrap();

        assert_eq!(fs::read(&destination).unwrap(), b"replacement");
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn changing_or_creating_destination_after_selection_rejects_begin() {
        let fixture = SaveFixture::new();
        for existing in [false, true] {
            let destination = fixture.output.join(format!("before-begin-{existing}.txt"));
            if existing {
                fs::write(&destination, b"original").unwrap();
            }
            let reference = fixture.select(&destination).unwrap();
            fs::write(&destination, b"external change has a different size").unwrap();

            assert_eq!(
                fixture
                    .host
                    .save_write_begin(&fixture.caller, &json!({"ref": reference["ref"]}))
                    .unwrap_err()
                    .code,
                "E_CONFLICT"
            );
            assert_eq!(
                fs::read(&destination).unwrap(),
                b"external change has a different size"
            );
        }
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn changing_or_creating_destination_during_transfer_preserves_external_bytes() {
        let fixture = SaveFixture::new();
        for existing in [false, true] {
            let destination = fixture.output.join(format!("before-commit-{existing}.txt"));
            if existing {
                fs::write(&destination, b"original").unwrap();
            }
            let transfer = fixture.begin(&fixture.select(&destination).unwrap());
            let temporary = fixture.temporary(&transfer);
            fixture.chunk(&transfer, b"plugin output");
            fs::write(&destination, b"external change has a different size").unwrap();

            assert_eq!(
                fixture
                    .host
                    .save_write_commit(&fixture.caller, &transfer)
                    .unwrap_err()
                    .code,
                "E_CONFLICT"
            );
            assert_eq!(
                fs::read(&destination).unwrap(),
                b"external change has a different size"
            );
            assert!(
                !temporary.exists(),
                "failed commit must discard staged bytes"
            );
        }
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn abort_is_idempotent_and_preserves_the_selected_file() {
        let fixture = SaveFixture::new();
        let destination = fixture.output.join("cancelled.txt");
        fs::write(&destination, b"keep me").unwrap();
        let transfer = fixture.begin(&fixture.select(&destination).unwrap());
        let temporary = fixture.temporary(&transfer);
        fixture.chunk(&transfer, b"incomplete output");

        for _ in 0..2 {
            assert_eq!(
                fixture
                    .host
                    .save_write_abort(&fixture.caller, &transfer)
                    .unwrap(),
                Value::Null
            );
        }

        assert_eq!(fs::read(&destination).unwrap(), b"keep me");
        assert!(!temporary.exists());
        assert_eq!(
            fixture
                .host
                .save_write_commit(&fixture.caller, &transfer)
                .unwrap_err()
                .code,
            "E_CONTEXT_EXPIRED"
        );
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn foreign_sessions_plugins_and_packages_cannot_consume_or_abort_a_save() {
        let fixture = SaveFixture::new();
        let destination = fixture.output.join("owned.txt");
        let reference = fixture.select(&destination).unwrap();
        let mut other_session = fixture.caller.clone();
        other_session.session_id = token().unwrap();
        let mut other_plugin = fixture.caller.clone();
        other_plugin.plugin_id = "dev.test.other".into();
        let mut other_package = fixture.caller.clone();
        other_package.package_hash = "b".repeat(64);
        let outsiders = [other_session, other_plugin, other_package];

        for outsider in &outsiders {
            assert_eq!(
                fixture
                    .host
                    .save_write_begin(outsider, &json!({"ref": reference["ref"]}))
                    .unwrap_err()
                    .code,
                "E_PERMISSION_DENIED"
            );
        }
        let transfer = fixture.begin(&reference);
        for outsider in &outsiders {
            assert_eq!(
                fixture
                    .host
                    .save_write_chunk(
                        outsider,
                        &json!({"transferId": transfer["transferId"], "data": BASE64.encode(b"intruder")}),
                    )
                    .unwrap_err()
                    .code,
                "E_PERMISSION_DENIED"
            );
            assert_eq!(
                fixture
                    .host
                    .save_write_commit(outsider, &transfer)
                    .unwrap_err()
                    .code,
                "E_PERMISSION_DENIED"
            );
            assert_eq!(
                fixture
                    .host
                    .save_write_abort(outsider, &transfer)
                    .unwrap_err()
                    .code,
                "E_PERMISSION_DENIED"
            );
        }

        fixture.chunk(&transfer, b"owner output");
        fixture
            .host
            .save_write_commit(&fixture.caller, &transfer)
            .unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"owner output");
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn ending_or_suspending_session_discards_selected_and_staged_output() {
        for revoke in [false, true] {
            let fixture = SaveFixture::new();
            let unused = fixture.select(&fixture.output.join("unused.txt")).unwrap();
            let destination = fixture.output.join("staged.txt");
            fs::write(&destination, b"original").unwrap();
            let transfer = fixture.begin(&fixture.select(&destination).unwrap());
            let temporary = fixture.temporary(&transfer);
            fixture.chunk(&transfer, b"incomplete output");

            if revoke {
                fixture.host.suspend_session(&fixture.caller.session_id);
            } else {
                fixture.host.end_session(&fixture.caller.session_id);
            }

            {
                let state = fixture.host.core.state.lock().unwrap();
                assert!(state.save_files.is_empty());
                assert!(state.save_transfers.is_empty());
            }
            assert_eq!(fs::read(&destination).unwrap(), b"original");
            assert!(!temporary.exists());
            assert_eq!(
                fixture
                    .host
                    .save_write_begin(&fixture.caller, &json!({"ref": unused["ref"]}))
                    .unwrap_err()
                    .code,
                if revoke {
                    "E_SUSPENDED"
                } else {
                    "E_CONTEXT_EXPIRED"
                }
            );
            assert_eq!(
                fixture
                    .host
                    .save_write_commit(&fixture.caller, &transfer)
                    .unwrap_err()
                    .code,
                if revoke {
                    "E_SUSPENDED"
                } else {
                    "E_CONTEXT_EXPIRED"
                }
            );
            fixture.assert_no_temporary_files();
        }
    }

    #[test]
    fn invalid_or_oversized_chunks_discard_staged_bytes_without_touching_destination() {
        let fixture = SaveFixture::new();
        for (encoded, error) in [
            ("not base64!".into(), "E_INVALID_PARAMS"),
            (BASE64.encode(vec![1; CHUNK_BYTES + 1]), "E_TOO_LARGE"),
        ] {
            let destination = fixture.output.join(format!("{error}.txt"));
            fs::write(&destination, b"original").unwrap();
            let transfer = fixture.begin(&fixture.select(&destination).unwrap());
            let temporary = fixture.temporary(&transfer);
            fixture.chunk(&transfer, b"valid earlier chunk");

            assert_eq!(
                fixture
                    .host
                    .save_write_chunk(
                        &fixture.caller,
                        &json!({"transferId": transfer["transferId"], "data": encoded}),
                    )
                    .unwrap_err()
                    .code,
                error
            );

            assert_eq!(fs::read(&destination).unwrap(), b"original");
            assert!(!temporary.exists());
        }
        fixture.assert_no_temporary_files();
    }

    #[test]
    fn selecting_host_control_paths_is_rejected_and_directories_are_invalid_save_targets() {
        let fixture = SaveFixture::new();
        assert_eq!(
            fixture
                .select(&fixture.root.join("control").join("output.txt"))
                .unwrap_err()
                .code,
            "E_PERMISSION_DENIED"
        );
        assert_eq!(
            fixture.select(&fixture.output).unwrap_err().code,
            "E_INVALID_PARAMS"
        );
    }

    #[test]
    fn save_does_not_require_a_declared_or_granted_permission_before_opening_picker() {
        let fixture = SaveFixture::new();
        let mut caller = fixture.caller.clone();
        caller.declared_permissions.clear();
        let auth = fixture
            .host
            .authorize(&caller, SAVE_PERMISSION, &json!({}))
            .unwrap();
        let destination = fixture.output.join("undeclared.txt");
        let selected = fixture
            .host
            .select_save_path(&caller, &destination, auth)
            .unwrap();
        assert_eq!(selected["path"], files::display_path(&destination));
        assert!(fixture.host.grants(&caller.plugin_id).is_empty());
    }

    #[test]
    fn publishing_a_new_file_never_overwrites_a_destination_that_appeared() {
        let fixture = SaveFixture::new();
        let source = fixture.output.join("completed.tmp");
        let destination = fixture.output.join("raced.txt");
        fs::write(&source, b"plugin output").unwrap();
        fs::write(&destination, b"external content").unwrap();

        assert_eq!(
            install_new_file(&source, &destination).unwrap_err().code,
            "E_CONFLICT"
        );

        assert_eq!(fs::read(&source).unwrap(), b"plugin output");
        assert_eq!(fs::read(&destination).unwrap(), b"external content");
    }

    #[test]
    fn suspending_session_cleans_save_refs_and_temporary_files() {
        let root = std::env::temp_dir().join(format!("qtools-save-picker-{}", token().unwrap()));
        let control = root.join("control");
        fs::create_dir_all(&control).unwrap();
        let host = PluginHost::new(control.clone(), vec![control.clone()]).unwrap();
        let caller = identity(token().unwrap());
        let grant = host
            .grant(
                &caller,
                GrantSpec {
                    permission: SAVE_PERMISSION.into(),
                    scope: json!({}),
                    lifetime: "session".into(),
                    expires_at: None,
                },
            )
            .unwrap();
        let authorization = host
            .authorize_grant(&caller, SAVE_PERMISSION, &grant.grant_id)
            .unwrap();

        let temp = root.join(".qtools-save-test.tmp");
        let temp_file = files::private_file(&temp).unwrap();
        let selected = SaveFile {
            plugin_id: caller.plugin_id.clone(),
            package_hash: caller.package_hash.clone(),
            session_id: caller.session_id.clone(),
            touched: now(),
            destination: root.join("output.txt"),
            initial: None,
            _guards: Vec::new(),
            auth: vec![authorization.clone()],
        };
        let transfer = SaveTransfer {
            selected: SaveFile {
                auth: vec![authorization],
                ..selected
            },
            file: Some(temp_file),
            temporary: temp.clone(),
            bytes: 0,
        };
        {
            let mut state = host.core.state.lock().unwrap();
            state.save_files.insert(
                "save-file-test".into(),
                SaveFile {
                    plugin_id: caller.plugin_id.clone(),
                    package_hash: caller.package_hash.clone(),
                    session_id: caller.session_id.clone(),
                    touched: now(),
                    destination: root.join("chosen.txt"),
                    initial: None,
                    _guards: Vec::new(),
                    auth: Vec::new(),
                },
            );
            state
                .save_transfers
                .insert("save-transfer-test".into(), transfer);
        }

        host.suspend_session(&caller.session_id);
        {
            let state = host.core.state.lock().unwrap();
            assert!(state.save_files.is_empty());
            assert!(state.save_transfers.is_empty());
        }
        assert!(
            !temp.exists(),
            "suspension must remove incomplete output bytes"
        );
        host.resume_session(&caller.session_id);
        assert!(!host
            .core
            .state
            .lock()
            .unwrap()
            .save_files
            .contains_key("save-file-test"));

        host.end_session(&caller.session_id);
        drop(host);
        let _ = fs::remove_dir_all(root);
    }
}
