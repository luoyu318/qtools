use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path},
    time::UNIX_EPOCH,
};

pub(super) struct Transfer {
    pub plugin_id: String,
    pub session_id: String,
    pub(super) touched: u64,
    pub auth: Vec<Authorization>,
    pub kind: TransferKind,
}
pub(super) enum TransferKind {
    Closed,
    Read {
        file: File,
        size: u64,
        _guards: Vec<File>,
        temporary: Option<PathBuf>,
    },
    Write {
        file: File,
        temporary: PathBuf,
        destination: PathBuf,
        expected: Option<String>,
        initial: Option<String>,
        bytes: u64,
        _guards: Vec<File>,
    },
}
impl Drop for Transfer {
    fn drop(&mut self) {
        let temporary = match &self.kind {
            TransferKind::Read { temporary, .. } => temporary.clone(),
            TransferKind::Write { temporary, .. } => Some(temporary.clone()),
            TransferKind::Closed => None,
        };
        // Windows handles use FILE_SHARE_DELETE for private transfer files.
        if let Some(path) = temporary {
            let _ = fs::remove_file(path);
        }
    }
}
pub(super) struct Watch {
    pub plugin_id: String,
    pub session_id: String,
    auth: Vec<Authorization>,
    path: PathBuf,
    recursive: bool,
    previous: HashMap<PathBuf, String>,
    pub(super) touched: u64,
}
pub(super) struct CheckedPath {
    pub path: PathBuf,
    pub guards: Vec<File>,
    pub file: Option<File>,
    pub version: Option<String>,
}

pub(super) fn replace_file(source: &Path, destination: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            core::PCWSTR,
            Win32::Storage::FileSystem::{
                MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
            },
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
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(PluginError::io)
        }
    }
    #[cfg(not(windows))]
    {
        fs::rename(source, destination).map_err(PluginError::io)
    }
}

fn network_path(value: &str) -> String {
    let value = value.replace('/', "\\");
    #[cfg(windows)]
    {
        use windows::{
            core::{PCWSTR, PWSTR},
            Win32::{
                NetworkManagement::WNet::WNetGetConnectionW, Storage::FileSystem::GetDriveTypeW,
            },
        };
        if value.as_bytes().get(1) == Some(&b':') {
            let root: Vec<_> = format!("{}\\", &value[..2])
                .encode_utf16()
                .chain(Some(0))
                .collect();
            if unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } == 4 {
                let local: Vec<_> = value[..2].encode_utf16().chain(Some(0)).collect();
                let mut buffer = vec![0_u16; 32768];
                let mut length = buffer.len() as u32;
                let result = unsafe {
                    WNetGetConnectionW(
                        PCWSTR(local.as_ptr()),
                        Some(PWSTR(buffer.as_mut_ptr())),
                        &mut length,
                    )
                };
                if result.0 == 0 {
                    let end = buffer
                        .iter()
                        .position(|character| *character == 0)
                        .unwrap_or(buffer.len());
                    return format!(
                        "{}{}",
                        String::from_utf16_lossy(&buffer[..end]),
                        &value[2..]
                    );
                }
                // A mapped remote drive cannot silently fall back to local-drive authorization.
                return format!("\\\\unresolved-mapped-drive{}", &value[2..]);
            }
        }
    }
    value
}
fn network_host(value: &str) -> Option<String> {
    let value = network_path(value);
    value
        .strip_prefix("\\\\")
        .and_then(|tail| tail.split('\\').next())
        .filter(|host| !host.is_empty())
        .map(str::to_ascii_lowercase)
}
fn validate_raw(path: &str) -> Result<PathBuf> {
    if path.is_empty() || path.len() > 32000 || path.contains('\0') {
        return Err(PluginError::invalid("文件路径无效。"));
    }
    #[cfg(windows)]
    {
        let value = path.replace('/', "\\");
        if value.starts_with("\\\\?\\")
            || value.starts_with("\\\\.\\")
            || value.starts_with("\\??\\")
            || value.starts_with("\\Device\\")
        {
            return Err(PluginError::invalid("不允许设备路径或扩展路径语法。"));
        }
        let drive = value.as_bytes().get(1) == Some(&b':')
            && value.as_bytes().get(2) == Some(&b'\\')
            && value.as_bytes()[0].is_ascii_alphabetic();
        if !drive && !value.starts_with("\\\\") {
            return Err(PluginError::invalid("请使用绝对文件路径。"));
        }
        let tail = if drive { &value[3..] } else { &value[2..] };
        if tail
            .split('\\')
            .filter(|part| !part.is_empty())
            .any(|part| {
                let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
                part == "."
                    || part == ".."
                    || part.contains(':')
                    || part.ends_with('.')
                    || part.ends_with(' ')
                    || part.contains(['<', '>', '"', '|', '?', '*'])
                    || matches!(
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
            })
        {
            return Err(PluginError::invalid(
                "文件路径含有不安全的名称、路径跳转或数据流。",
            ));
        }
    }
    let path = PathBuf::from(path);
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
    {
        return Err(PluginError::invalid("文件路径必须是无跳转的绝对路径。"));
    }
    Ok(path)
}
fn reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}
fn open_lock(path: &Path, directory: bool, readable: bool) -> Result<File> {
    open_lock_mode(path, directory, readable, false)
}
fn open_lock_mode(path: &Path, directory: bool, readable: bool, mutation: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(readable || !directory);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Denying WRITE and DELETE keeps the path identity and reparse data stable.
        options
            .access_mode(
                (if directory { 0x80 } else { 0x80000000 }) | if mutation { 0x10000 } else { 0 },
            )
            .share_mode(1)
            .custom_flags(0x00200000 | if directory { 0x02000000 } else { 0 });
    }
    #[cfg(not(windows))]
    {
        options.read(true);
    }
    let file = options.open(path).map_err(PluginError::io)?;
    if reparse(&file.metadata().map_err(PluginError::io)?) {
        return Err(PluginError::denied(
            "不能访问符号链接、联接点或重解析文件。",
        ));
    }
    Ok(file)
}
fn final_path(file: &File) -> Result<PathBuf> {
    #[cfg(windows)]
    {
        use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{GetFinalPathNameByHandleW, GETFINALPATHNAMEBYHANDLE_FLAGS},
        };
        let mut buffer = vec![0_u16; 32768];
        let length = unsafe {
            GetFinalPathNameByHandleW(
                HANDLE(file.as_raw_handle()),
                &mut buffer,
                GETFINALPATHNAMEBYHANDLE_FLAGS(0),
            )
        } as usize;
        if length == 0 || length >= buffer.len() {
            return Err(PluginError::io(std::io::Error::last_os_error()));
        }
        Ok(PathBuf::from(std::ffi::OsString::from_wide(
            &buffer[..length],
        )))
    }
    #[cfg(not(windows))]
    {
        use std::os::fd::AsRawFd;
        fs::canonicalize(format!("/proc/self/fd/{}", file.as_raw_fd())).map_err(PluginError::io)
    }
}
fn reject_hardlinks(file: &File) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe {
            GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)
                .map_err(PluginError::io)?;
        }
        if info.nNumberOfLinks > 1 {
            return Err(PluginError::denied("不允许访问具有多个硬链接的文件。"));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().map_err(PluginError::io)?.nlink() > 1 {
            return Err(PluginError::denied("不允许访问具有多个硬链接的文件。"));
        }
    }
    Ok(())
}
fn path_key(path: &Path) -> String {
    #[cfg(windows)]
    {
        network_path(&display_path(path))
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    }
    #[cfg(not(windows))]
    {
        path.to_string_lossy().trim_end_matches('/').to_string()
    }
}
fn within(path: &Path, root: &Path, recursive: bool) -> bool {
    let path = path_key(path);
    let root = path_key(root);
    if path == root {
        return true;
    }
    if !recursive {
        return false;
    }
    path.strip_prefix(&root)
        .is_some_and(|tail| tail.starts_with(std::path::MAIN_SEPARATOR))
}
fn check_reserved(core: &Core, path: &Path) -> Result<()> {
    if core
        .reserved_roots
        .iter()
        .any(|root| within(path, root, true))
    {
        return Err(PluginError::denied("宿主控制目录不在文件授权范围内。"));
    }
    Ok(())
}
fn check_control_ancestor(core: &Core, path: &Path) -> Result<()> {
    check_reserved(core, path)?;
    if core
        .reserved_roots
        .iter()
        .any(|root| within(root, path, true))
    {
        return Err(PluginError::denied(
            "不能删除或移动包含宿主控制目录的上级目录。",
        ));
    }
    Ok(())
}
fn version(file: &File) -> Result<String> {
    let metadata = file.metadata().map_err(PluginError::io)?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|time| time.as_nanos())
        .unwrap_or(0);
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe {
            GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)
                .map_err(PluginError::io)?;
        }
        Ok(format!(
            "{:x}-{:x}{:08x}-{}-{modified}",
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
            metadata.len()
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}-{}-{}-{modified}",
            metadata.dev(),
            metadata.ino(),
            metadata.len()
        ))
    }
    #[cfg(not(any(windows, unix)))]
    {
        Ok(format!("{}-{modified}", metadata.len()))
    }
}
pub(super) fn checked_path(core: &Core, raw: &str, allow_missing: bool) -> Result<CheckedPath> {
    checked_path_inner(core, raw, allow_missing, false, false)
}
pub(super) fn trusted_path(core: &Core, raw: &str) -> Result<CheckedPath> {
    checked_path_inner(core, raw, false, true, false)
}
fn checked_path_inner(
    core: &Core,
    raw: &str,
    allow_missing: bool,
    trusted_native: bool,
    mutation: bool,
) -> Result<CheckedPath> {
    let path = validate_raw(raw)?;
    let mut guards = Vec::new();
    let mut current = PathBuf::new();
    let components: Vec<_> = path.components().collect();
    for (index, part) in components.iter().enumerate() {
        current.push(part.as_os_str());
        if matches!(part, Component::Prefix(_)) {
            continue;
        }
        let last = index + 1 == components.len();
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if reparse(&metadata) {
                    return Err(PluginError::denied(
                        "路径经过符号链接、联接点或重解析点，已拒绝。",
                    ));
                }
                if !last && !metadata.is_dir() {
                    return Err(PluginError::invalid("路径的父级不是目录。"));
                }
                let file = open_lock_mode(
                    &current,
                    metadata.is_dir(),
                    !metadata.is_dir(),
                    last && mutation,
                )?;
                let resolved = final_path(&file)?;
                if last {
                    if !trusted_native {
                        check_reserved(core, &resolved)?;
                        if !metadata.is_dir() {
                            reject_hardlinks(&file)?;
                        }
                    }
                    let version = version(&file)?;
                    return Ok(CheckedPath {
                        path: resolved,
                        guards,
                        file: Some(file),
                        version: Some(version),
                    });
                }
                guards.push(file);
            }
            Err(error) if last && allow_missing && error.kind() == std::io::ErrorKind::NotFound => {
                let parent = guards
                    .last()
                    .ok_or_else(|| PluginError::invalid("不能创建卷根路径。"))?;
                let resolved = final_path(parent)?.join(part.as_os_str());
                check_reserved(core, &resolved)?;
                return Ok(CheckedPath {
                    path: resolved,
                    guards,
                    file: None,
                    version: None,
                });
            }
            Err(error) => {
                return Err(if error.kind() == std::io::ErrorKind::NotFound {
                    PluginError::new("E_NOT_FOUND", "文件或目录不存在。")
                } else {
                    PluginError::io(error)
                })
            }
        }
    }
    Err(PluginError::invalid("无效文件路径。"))
}
pub(super) fn validate_scope(core: &Core, scope: &mut Value) -> Result<()> {
    match string(scope, "kind")? {
        "all-user-accessible" => {
            if scope
                .get("includeRemovable")
                .is_some_and(|value| !value.is_boolean())
            {
                return Err(PluginError::invalid("移动盘范围无效。"));
            }
        }
        "paths" => {
            let paths = super::network::string_array(scope, "paths", 64)?;
            let mut normalized = Vec::new();
            for path in paths {
                validate_raw(&path)?;
                // Merely approving a UNC path must not establish a network connection.
                let path = if network_host(&path).is_some() {
                    PathBuf::from(network_path(&path))
                } else {
                    checked_path(core, &path, true)?.path
                };
                normalized.push(Value::String(display_path(&path)));
            }
            scope["paths"] = Value::Array(normalized);
            if scope
                .get("recursive")
                .is_some_and(|value| !value.is_boolean())
            {
                return Err(PluginError::invalid("递归范围无效。"));
            }
        }
        _ => return Err(PluginError::invalid("文件授权范围无效。")),
    }
    Ok(())
}
fn removable(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{core::PCWSTR, Win32::Storage::FileSystem::GetDriveTypeW};
        let text = path.to_string_lossy();
        let text = text.strip_prefix("\\\\?\\").unwrap_or(&text);
        if text.as_bytes().get(1) != Some(&b':') {
            return false;
        }
        let root: Vec<_> = std::ffi::OsStr::new(&format!("{}\\", &text[..2]))
            .encode_wide()
            .chain(Some(0))
            .collect();
        unsafe { matches!(GetDriveTypeW(PCWSTR(root.as_ptr())), 2 | 5) }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}
fn scope_accepts(scope: &Value, path: &Path) -> bool {
    match scope.get("kind").and_then(Value::as_str) {
        Some("all-user-accessible") => all_user_volume_allowed(scope, removable(path)),
        Some("paths") => scope
            .get("paths")
            .and_then(Value::as_array)
            .is_some_and(|roots| {
                roots
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|root| within(path, &PathBuf::from(root), boolean(scope, "recursive")))
            }),
        _ => false,
    }
}
fn all_user_volume_allowed(scope: &Value, is_removable: bool) -> bool {
    !is_removable || boolean(scope, "includeRemovable")
}

#[cfg(test)]
mod volume_tests {
    use super::*;
    #[test]
    fn broad_local_grants_require_explicit_removable_volume_approval() {
        let local = json!({"kind":"all-user-accessible"});
        assert!(all_user_volume_allowed(&local, false));
        assert!(!all_user_volume_allowed(&local, true));
        assert!(!all_user_volume_allowed(
            &json!({"includeRemovable":"true"}),
            true
        ));
        assert!(all_user_volume_allowed(
            &json!({"includeRemovable":true}),
            true
        ));
    }
}
impl PluginHost {
    fn check_network_path(&self, identity: &Identity, raw: &str) -> Result<Vec<Authorization>> {
        validate_raw(raw)?;
        if let Some(host) = network_host(raw) {
            let auth = self.acquire(identity, "fs.network", |scope| {
                scope
                    .get("hosts")
                    .and_then(Value::as_array)
                    .is_some_and(|hosts| {
                        hosts.iter().any(|value| {
                            value
                                .as_str()
                                .is_some_and(|allowed| allowed.eq_ignore_ascii_case(&host))
                        })
                    })
            })?;
            auth.check()?;
            Ok(vec![auth])
        } else {
            Ok(vec![])
        }
    }
    pub(super) fn file_authorization(
        &self,
        identity: &Identity,
        permission: &str,
        raw: &str,
        allow_missing: bool,
    ) -> Result<(CheckedPath, Vec<Authorization>)> {
        let mut auth = self.check_network_path(identity, raw)?;
        // Require a matching lexical scope before opening even a metadata handle.
        let grant = self.acquire(identity, permission, |scope| {
            scope_accepts(scope, &PathBuf::from(raw))
        })?;
        let checked = checked_path_inner(
            &self.core,
            raw,
            allow_missing,
            false,
            permission == "fs.delete",
        )?;
        let allowed = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "授权锁不可用。"))?
            .grants
            .iter()
            .find(|record| record.grant_id == grant.inner.leases[0].grant_id)
            .is_some_and(|record| scope_accepts(&record.scope, &checked.path));
        if !allowed {
            return Err(PluginError::new(
                "E_SCOPE_MISMATCH",
                "路径的最终身份超出授权范围。",
            ));
        }
        grant.check()?;
        auth.push(grant);
        Ok((checked, auth))
    }
    fn put_transfer(&self, id: String, transfer: Transfer) -> Result<()> {
        for auth in &transfer.auth {
            auth.check()?;
        }
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "传输锁不可用。"))?;
        for auth in &transfer.auth {
            auth.check_locked(&state)?;
        }
        if state
            .transfers
            .values()
            .filter(|other| other.session_id == transfer.session_id)
            .count()
            >= MAX_ACTIVE
        {
            return Err(PluginError::new("E_TOO_LARGE", "活动文件传输超过限制。"));
        }
        state.transfers.insert(id, transfer);
        Ok(())
    }
    fn take_transfer(&self, identity: &Identity, id: &str) -> Result<Transfer> {
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "传输锁不可用。"))?;
        let transfer = state
            .transfers
            .get(id)
            .ok_or_else(|| PluginError::new("E_NOT_FOUND", "传输已结束或不存在。"))?;
        if transfer.plugin_id != identity.plugin_id || transfer.session_id != identity.session_id {
            return Err(PluginError::denied("不能访问其他会话的传输。"));
        }
        let mut transfer = state.transfers.remove(id).unwrap();
        drop(state);
        if now().saturating_sub(transfer.touched) > 5 * 60_000 {
            return Err(PluginError::new(
                "E_CONTEXT_EXPIRED",
                "文件传输已闲置超时。",
            ));
        }
        for auth in &transfer.auth {
            auth.check()?;
        }
        transfer.touched = now();
        Ok(transfer)
    }
    pub(super) fn store_download(
        &self,
        identity: &Identity,
        file: File,
        path: PathBuf,
        size: u64,
        auth: Vec<Authorization>,
    ) -> Result<Value> {
        let id = token()?;
        self.put_transfer(
            id.clone(),
            Transfer {
                plugin_id: identity.plugin_id.clone(),
                session_id: identity.session_id.clone(),
                touched: now(),
                auth,
                kind: TransferKind::Read {
                    file,
                    size,
                    _guards: vec![],
                    temporary: Some(path),
                },
            },
        )?;
        Ok(json!({"transferId":id,"size":size}))
    }
    pub(super) fn read_transfer_chunk(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let id = string(params, "transferId")?;
        let mut transfer = self.take_transfer(identity, id)?;
        let result = if let TransferKind::Read { file, size, .. } = &mut transfer.kind {
            let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
            let length = params
                .get("length")
                .and_then(Value::as_u64)
                .unwrap_or(CHUNK_BYTES as u64);
            if length == 0 || length > CHUNK_BYTES as u64 || offset > *size {
                return Err(PluginError::invalid("读取位置或分块大小无效。"));
            }
            file.seek(SeekFrom::Start(offset))
                .map_err(PluginError::io)?;
            let mut buffer = vec![0; length.min(size.saturating_sub(offset)) as usize];
            file.read_exact(&mut buffer).map_err(PluginError::io)?;
            for auth in &transfer.auth {
                auth.check()?;
            }
            Ok(
                json!({"data":BASE64.encode(&buffer),"offset":offset,"eof":offset+buffer.len() as u64>=*size}),
            )
        } else {
            Err(PluginError::invalid("此传输不可读取。"))
        };
        if result.is_ok() {
            self.put_transfer(id.into(), transfer)?;
        }
        result
    }
    fn begin_write(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let raw = string(params, "path")?;
        let (mut checked, auth) = self.file_authorization(identity, "fs.write", raw, true)?;
        if boolean(params, "createNew") && checked.file.is_some() {
            return Err(PluginError::new("E_CONFLICT", "目标文件已存在，未覆盖。"));
        }
        if checked
            .file
            .as_ref()
            .is_some_and(|file| file.metadata().is_ok_and(|meta| meta.is_dir()))
        {
            return Err(PluginError::invalid("不能将目录作为文件覆盖。"));
        }
        let expected = params
            .get("expectedVersion")
            .and_then(Value::as_str)
            .map(str::to_owned);
        check_expected(&expected, &checked.version)?;
        // The entry itself is replaced, so a concurrently inserted final symlink is never followed.
        checked.file.take();
        let temporary = checked
            .path
            .parent()
            .ok_or_else(|| PluginError::invalid("目标父目录无效。"))?
            .join(format!(".qtools-{}.tmp", token()?));
        let file = private_file(&temporary)?;
        let id = token()?;
        self.put_transfer(
            id.clone(),
            Transfer {
                plugin_id: identity.plugin_id.clone(),
                session_id: identity.session_id.clone(),
                touched: now(),
                auth,
                kind: TransferKind::Write {
                    file,
                    temporary,
                    destination: checked.path,
                    expected,
                    initial: checked.version,
                    bytes: 0,
                    _guards: checked.guards,
                },
            },
        )?;
        Ok(json!({"transferId":id}))
    }
    fn write_chunk(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let id = string(params, "transferId")?;
        let bytes = BASE64
            .decode(string(params, "data")?)
            .map_err(|_| PluginError::invalid("分块编码无效。"))?;
        if bytes.len() > CHUNK_BYTES {
            return Err(PluginError::new("E_TOO_LARGE", "分块不能超过64 KB。"));
        }
        let mut transfer = self.take_transfer(identity, id)?;
        let total = if let TransferKind::Write {
            file, bytes: total, ..
        } = &mut transfer.kind
        {
            if total.saturating_add(bytes.len() as u64) > MAX_TRANSFER_BYTES {
                return Err(PluginError::new("E_TOO_LARGE", "单次传输不能超过256 MB。"));
            }
            file.write_all(&bytes).map_err(PluginError::io)?;
            *total += bytes.len() as u64;
            *total
        } else {
            return Err(PluginError::invalid("此传输不可写入。"));
        };
        self.put_transfer(id.into(), transfer)?;
        Ok(json!({"bytesWritten":total}))
    }
    fn commit_write(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let mut transfer = self.take_transfer(identity, string(params, "transferId")?)?;
        if let TransferKind::Write {
            file,
            temporary,
            destination,
            expected,
            initial,
            bytes,
            _guards,
        } = std::mem::replace(&mut transfer.kind, TransferKind::Closed)
        {
            let result = (|| {
                file.sync_all().map_err(PluginError::io)?;
                let current = checked_path(&self.core, &display_path(&destination), true)?;
                if current.version != initial {
                    return Err(PluginError::new(
                        "E_CONFLICT",
                        "目标文件在写入期间发生变化，已保留原文件。",
                    ));
                }
                check_expected(&expected, &current.version)?;
                drop(current);
                for auth in &transfer.auth {
                    auth.check()?;
                }
                drop(file);
                replace_file(&temporary, &destination)?;
                let result = checked_path(&self.core, &display_path(&destination), false)?;
                Ok(json!({"bytesWritten":bytes,"version":result.version}))
            })();
            if result.is_err() {
                let _ = fs::remove_file(&temporary);
            }
            drop(_guards);
            result
        } else {
            Err(PluginError::invalid("此传输不可提交。"))
        }
    }
    pub(super) fn files_dispatch(
        &self,
        identity: &Identity,
        method: &str,
        params: &Value,
    ) -> Result<Value> {
        match method {
            "fs.readChunk" => return self.read_transfer_chunk(identity, params),
            "fs.writeBegin" => return self.begin_write(identity, params),
            "fs.writeChunk" => return self.write_chunk(identity, params),
            "fs.writeCommit" => return self.commit_write(identity, params),
            "fs.close" | "fs.writeAbort" => {
                self.take_transfer(identity, string(params, "transferId")?)?;
                return Ok(Value::Null);
            }
            "fs.unwatch" => {
                let id = string(params, "watchId")?;
                let mut state = self
                    .core
                    .state
                    .lock()
                    .map_err(|_| PluginError::new("E_INTERNAL", "监视锁不可用。"))?;
                let watch = state
                    .watches
                    .get(id)
                    .ok_or_else(|| PluginError::new("E_NOT_FOUND", "监视不存在。"))?;
                if watch.plugin_id != identity.plugin_id || watch.session_id != identity.session_id
                {
                    return Err(PluginError::denied("不能访问其他会话的监视。"));
                }
                let removed = state.watches.remove(id);
                drop(state);
                drop(removed);
                return Ok(Value::Null);
            }
            "fs.poll" => return self.poll_watch(identity, params),
            "fs.write" => {
                let data = match params
                    .get("encoding")
                    .and_then(Value::as_str)
                    .unwrap_or("utf8")
                {
                    "utf8" => params
                        .get("data")
                        .and_then(Value::as_str)
                        .ok_or_else(|| PluginError::invalid("文件内容无效。"))?
                        .as_bytes()
                        .to_vec(),
                    "base64" => BASE64
                        .decode(
                            params
                                .get("data")
                                .and_then(Value::as_str)
                                .ok_or_else(|| PluginError::invalid("文件内容无效。"))?,
                        )
                        .map_err(|_| PluginError::invalid("内容编码无效。"))?,
                    _ => return Err(PluginError::invalid("文件编码必须为utf8或base64。")),
                };
                if data.len() > CHUNK_BYTES {
                    return Err(PluginError::new(
                        "E_TOO_LARGE",
                        "大文件请使用分块写入接口。",
                    ));
                }
                let created = self.begin_write(identity, params)?;
                let id = created["transferId"].clone();
                self.write_chunk(
                    identity,
                    &json!({"transferId":id,"data":BASE64.encode(data)}),
                )?;
                return self.commit_write(identity, &json!({"transferId":id}));
            }
            _ => {}
        }
        let raw = string(params, "path")?;
        let permission = match method {
            "fs.stat" | "fs.list" | "fs.read" | "fs.openRead" => "fs.read",
            "fs.mkdir" => "fs.write",
            "fs.delete" | "fs.move" => "fs.delete",
            "fs.watch" => "fs.watch",
            _ => return Err(PluginError::new("E_UNSUPPORTED", "未支持的文件接口。")),
        };
        let (mut checked, auth) =
            self.file_authorization(identity, permission, raw, method == "fs.mkdir")?;
        match method {
            "fs.stat" => {
                let metadata = checked
                    .file
                    .as_ref()
                    .unwrap()
                    .metadata()
                    .map_err(PluginError::io)?;
                Ok(
                    json!({"name":checked.path.file_name().map(|name|name.to_string_lossy()),"path":display_path(&checked.path),"size":metadata.len(),"isDirectory":metadata.is_dir(),"version":checked.version,"modifiedAt":metadata.modified().ok().and_then(|time|time.duration_since(UNIX_EPOCH).ok()).map(|time|time.as_millis() as u64)}),
                )
            }
            "fs.list" => {
                if !checked
                    .file
                    .as_ref()
                    .unwrap()
                    .metadata()
                    .map_err(PluginError::io)?
                    .is_dir()
                {
                    return Err(PluginError::invalid("目标不是目录。"));
                }
                let mut entries = Vec::new();
                for entry in fs::read_dir(&checked.path).map_err(PluginError::io)? {
                    if entries.len() >= 1024 {
                        return Err(PluginError::new(
                            "E_TOO_LARGE",
                            "目录超过1024项，请缩小选择范围。",
                        ));
                    }
                    let entry = entry.map_err(PluginError::io)?;
                    let metadata = fs::symlink_metadata(entry.path()).map_err(PluginError::io)?;
                    if reparse(&metadata) {
                        continue;
                    }
                    if check_reserved(&self.core, &entry.path()).is_err() {
                        continue;
                    }
                    entries.push(json!({"name":entry.file_name().to_string_lossy(),"path":display_path(&entry.path()),"isDirectory":metadata.is_dir(),"size":metadata.len()}));
                }
                for auth in &auth {
                    auth.check()?;
                }
                Ok(json!({"entries":entries}))
            }
            "fs.read" | "fs.openRead" => {
                let file = checked.file.take().unwrap();
                let size = file.metadata().map_err(PluginError::io)?.len();
                if size > MAX_TRANSFER_BYTES {
                    return Err(PluginError::new("E_TOO_LARGE", "单次读取不能超过256 MB。"));
                }
                if method == "fs.openRead" {
                    let id = token()?;
                    self.put_transfer(
                        id.clone(),
                        Transfer {
                            plugin_id: identity.plugin_id.clone(),
                            session_id: identity.session_id.clone(),
                            touched: now(),
                            auth,
                            kind: TransferKind::Read {
                                file,
                                size,
                                _guards: checked.guards,
                                temporary: None,
                            },
                        },
                    )?;
                    return Ok(json!({"transferId":id,"size":size,"version":checked.version}));
                }
                if size > CHUNK_BYTES as u64 {
                    return Err(PluginError::new(
                        "E_TOO_LARGE",
                        "大文件请使用分块读取接口。",
                    ));
                }
                let mut bytes = Vec::new();
                file.take(CHUNK_BYTES as u64 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(PluginError::io)?;
                for auth in &auth {
                    auth.check()?;
                }
                let encoding = params
                    .get("encoding")
                    .and_then(Value::as_str)
                    .unwrap_or("utf8");
                let data = match encoding {
                    "utf8" => String::from_utf8(bytes).map_err(|_| {
                        PluginError::invalid("文件不是UTF-8文本，请使用base64编码。")
                    })?,
                    "base64" => BASE64.encode(bytes),
                    _ => return Err(PluginError::invalid("文件编码无效。")),
                };
                Ok(json!({"data":data,"encoding":encoding,"size":size,"version":checked.version}))
            }
            "fs.mkdir" => {
                if checked.file.is_some() {
                    return Err(PluginError::new("E_CONFLICT", "目标已存在。"));
                }
                for auth in &auth {
                    auth.check()?;
                }
                fs::create_dir(&checked.path).map_err(PluginError::io)?;
                Ok(Value::Null)
            }
            "fs.delete" => {
                let recursive = boolean(params, "recursive");
                let permanent = boolean(params, "permanent");
                if (recursive || permanent) && !boolean(params, "confirmed") {
                    return Err(PluginError::denied("永久或递归删除需要宿主逐次确认。"));
                }
                let file = checked.file.take().unwrap();
                let directory = file.metadata().map_err(PluginError::io)?.is_dir();
                check_control_ancestor(&self.core, &checked.path)?;
                if directory {
                    let entries = fs::read_dir(&checked.path).map_err(PluginError::io)?;
                    if !recursive && entries.count() > 0 {
                        return Err(PluginError::invalid("目录非空，请明确选择递归删除。"));
                    }
                    if recursive {
                        scan_tree(&self.core, &checked.path, true, Some(&file))?;
                    }
                }
                check_expected(
                    &params
                        .get("expectedVersion")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    &checked.version,
                )?;
                for auth in &auth {
                    auth.check()?;
                }
                if permanent {
                    if directory {
                        remove_tree_checked(&self.core, &checked.path, file, &auth, &mut 0)?;
                    } else {
                        remove_by_handle(file, &checked.path)?;
                    }
                } else {
                    drop(file);
                    trash::delete(&checked.path).map_err(PluginError::io)?;
                }
                Ok(json!({"deleted":true,"permanent":permanent}))
            }
            "fs.move" => {
                let destination = string(params, "destination")?;
                let (target, write_auth) =
                    self.file_authorization(identity, "fs.write", destination, true)?;
                if target.file.is_some() {
                    return Err(PluginError::new("E_CONFLICT", "移动目标已存在，未覆盖。"));
                }
                check_control_ancestor(&self.core, &checked.path)?;
                let file = checked.file.take().unwrap();
                if file.metadata().map_err(PluginError::io)?.is_dir() {
                    scan_tree(&self.core, &checked.path, true, Some(&file))?;
                }
                check_expected(
                    &params
                        .get("expectedVersion")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    &checked.version,
                )?;
                for auth in auth.iter().chain(write_auth.iter()) {
                    auth.check()?;
                }
                rename_by_handle(&file, &checked.path, &target.path)?;
                Ok(json!({"path":display_path(&target.path)}))
            }
            "fs.watch" => {
                let recursive = boolean(params, "recursive");
                let previous =
                    scan_tree(&self.core, &checked.path, recursive, checked.file.as_ref())?;
                let id = token()?;
                let watch = Watch {
                    plugin_id: identity.plugin_id.clone(),
                    session_id: identity.session_id.clone(),
                    auth,
                    path: checked.path,
                    recursive,
                    previous,
                    touched: now(),
                };
                drop(checked.file);
                let mut state = self
                    .core
                    .state
                    .lock()
                    .map_err(|_| PluginError::new("E_INTERNAL", "监视锁不可用。"))?;
                for auth in &watch.auth {
                    auth.check_locked(&state)?;
                }
                if state
                    .watches
                    .values()
                    .filter(|other| other.session_id == identity.session_id)
                    .count()
                    >= MAX_ACTIVE
                {
                    drop(state);
                    return Err(PluginError::new("E_TOO_LARGE", "监视任务超过限制。"));
                }
                state.watches.insert(id.clone(), watch);
                Ok(json!({"watchId":id,"mode":"poll","intervalMs":1000}))
            }
            _ => unreachable!(),
        }
    }
    fn poll_watch(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let id = string(params, "watchId")?;
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "监视锁不可用。"))?;
        let watch = state
            .watches
            .get(id)
            .ok_or_else(|| PluginError::new("E_NOT_FOUND", "监视已结束。"))?;
        if watch.plugin_id != identity.plugin_id || watch.session_id != identity.session_id {
            return Err(PluginError::denied("不能访问其他会话的监视。"));
        }
        let mut watch = state.watches.remove(id).unwrap();
        drop(state);
        if now().saturating_sub(watch.touched) > 5 * 60_000 {
            return Err(PluginError::new("E_CONTEXT_EXPIRED", "监视已闲置超时。"));
        }
        for auth in &watch.auth {
            auth.check()?;
        }
        // Repeat handle validation on every poll: a replaced directory cannot escape the grant.
        let checked = checked_path(&self.core, &display_path(&watch.path), false)?;
        let current = scan_tree(
            &self.core,
            &checked.path,
            watch.recursive,
            checked.file.as_ref(),
        )?;
        let mut events = Vec::new();
        for (path, version) in &current {
            match watch.previous.get(path) {
                None => events.push(json!({"type":"created","path":display_path(path)})),
                Some(old) if old != version => {
                    events.push(json!({"type":"changed","path":display_path(path)}))
                }
                _ => {}
            }
        }
        for path in watch.previous.keys() {
            if !current.contains_key(path) {
                events.push(json!({"type":"deleted","path":display_path(path)}));
            }
        }
        for auth in &watch.auth {
            auth.check()?;
        }
        watch.previous = current;
        watch.touched = now();
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "监视锁不可用。"))?;
        for auth in &watch.auth {
            auth.check_locked(&state)?;
        }
        state.watches.insert(id.into(), watch);
        Ok(json!({"events":events}))
    }
}
fn check_expected(expected: &Option<String>, current: &Option<String>) -> Result<()> {
    if let Some(expected) = expected {
        if current.as_ref() != Some(expected) {
            return Err(PluginError::new(
                "E_CONFLICT",
                "目标文件版本发生变化，未覆盖原文件。",
            ));
        }
    }
    Ok(())
}
pub(super) fn display_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(tail) = value.strip_prefix("\\\\?\\UNC\\") {
            return format!("\\\\{tail}");
        }
        if let Some(tail) = value.strip_prefix("\\\\?\\") {
            return tail.into();
        }
    }
    value.into_owned()
}
pub(super) fn private_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1 | 4);
    }
    options.open(path).map_err(PluginError::io)
}
fn rename_by_handle(file: &File, source: &Path, destination: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{FileRenameInfo, SetFileInformationByHandle, FILE_RENAME_INFO},
        };
        let name: Vec<_> = display_path(destination).encode_utf16().collect();
        let length = std::mem::offset_of!(FILE_RENAME_INFO, FileName) + name.len() * 2;
        let mut allocation = vec![0_u64; length.div_ceil(8)];
        let info = allocation.as_mut_ptr() as *mut FILE_RENAME_INFO;
        unsafe {
            (*info).FileNameLength = (name.len() * 2) as u32;
            (*info).Anonymous.ReplaceIfExists = false;
            std::ptr::copy_nonoverlapping(name.as_ptr(), (*info).FileName.as_mut_ptr(), name.len());
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileRenameInfo,
                info as *const _,
                length as u32,
            )
            .map_err(PluginError::io)?;
        }
        let _ = source;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = file;
        if destination.exists() {
            return Err(PluginError::new("E_CONFLICT", "移动目标已存在。"));
        }
        fs::rename(source, destination).map_err(PluginError::io)
    }
}
fn remove_by_handle(file: File, path: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
            },
        };
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        unsafe {
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileDispositionInfo,
                &info as *const _ as *const _,
                std::mem::size_of_val(&info) as u32,
            )
            .map_err(PluginError::io)?;
        }
        drop(file);
        let _ = path;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let directory = file.metadata().map_err(PluginError::io)?.is_dir();
        drop(file);
        if directory {
            fs::remove_dir(path)
        } else {
            fs::remove_file(path)
        }
        .map_err(PluginError::io)
    }
}

fn remove_tree_checked(
    core: &Core,
    path: &Path,
    file: File,
    auth: &[Authorization],
    count: &mut usize,
) -> Result<()> {
    *count += 1;
    if *count > 4096 {
        return Err(PluginError::new("E_TOO_LARGE", "递归删除超过4096项。"));
    }
    for authorization in auth {
        authorization.check()?;
    }
    if file.metadata().map_err(PluginError::io)?.is_dir() {
        // Retain the checked root identity until removal by handle. Reopening a
        // tree by path after dropping it would permit a directory swap.
        for child in fs::read_dir(path).map_err(PluginError::io)? {
            let child = child.map_err(PluginError::io)?;
            let child_path = child.path();
            check_reserved(core, &child_path)?;
            let metadata = fs::symlink_metadata(&child_path).map_err(PluginError::io)?;
            if reparse(&metadata) {
                return Err(PluginError::denied("递归删除遇到重解析点，已停止。"));
            }
            let child_file = open_lock_mode(&child_path, metadata.is_dir(), false, true)?;
            if path_key(&final_path(&child_file)?) != path_key(&child_path) {
                return Err(PluginError::denied("递归删除目标身份已变化。"));
            }
            reject_hardlinks(&child_file)?;
            remove_tree_checked(core, &child_path, child_file, auth, count)?;
        }
    }
    for authorization in auth {
        authorization.check()?;
    }
    remove_by_handle(file, path)
}
fn scan_tree(
    core: &Core,
    path: &Path,
    recursive: bool,
    root_file: Option<&File>,
) -> Result<HashMap<PathBuf, String>> {
    let mut result = HashMap::new();
    let mut stack = vec![path.to_path_buf()];
    let mut directories = Vec::new();
    while let Some(path) = stack.pop() {
        if check_reserved(core, &path).is_err() {
            continue;
        }
        if result.len() >= 4096 {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "目录监视或递归操作超过4096项。",
            ));
        }
        let metadata = fs::symlink_metadata(&path).map_err(PluginError::io)?;
        if reparse(&metadata) {
            return Err(PluginError::denied(
                "递归操作遇到重解析点或符号链接，已停止。",
            ));
        }
        let signature = format!(
            "{}-{}",
            metadata.len(),
            metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|time| time.as_nanos())
                .unwrap_or(0)
        );
        result.insert(path.clone(), signature);
        if metadata.is_dir() && (recursive || result.len() == 1) {
            // Keep every visited directory locked until the complete scan finishes.
            // Future stack entries can never traverse a parent replaced by a reparse point.
            let directory = if directories.is_empty() {
                if let Some(root) = root_file {
                    root.try_clone().map_err(PluginError::io)?
                } else {
                    open_lock(&path, true, false)?
                }
            } else {
                open_lock(&path, true, false)?
            };
            if reparse(&directory.metadata().map_err(PluginError::io)?) {
                return Err(PluginError::denied("目录在扫描中变成重解析点。"));
            }
            directories.push(directory);
            for item in fs::read_dir(&path).map_err(PluginError::io)? {
                let item = item.map_err(PluginError::io)?;
                stack.push(item.path());
            }
        }
    }
    Ok(result)
}

pub(super) fn hash_file(file: &mut File) -> Result<String> {
    file.seek(SeekFrom::Start(0)).map_err(PluginError::io)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; CHUNK_BYTES];
    loop {
        let count = file.read(&mut buffer).map_err(PluginError::io)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    file.seek(SeekFrom::Start(0)).map_err(PluginError::io)?;
    Ok(format!("{:x}", hash.finalize()))
}
