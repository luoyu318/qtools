//! Native selection of existing file and directory paths for UI and Node plugins.
use super::*;

const PATH_PERMISSION: &str = "context.paths.selected";
const MAX_SELECTED_PATHS: usize = 64;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct PickerOptions {
    directory: bool,
    multiple: bool,
}

fn picker_options(params: &Value) -> Result<PickerOptions> {
    let object = params
        .as_object()
        .ok_or_else(|| PluginError::invalid("路径选择参数必须是对象。"))?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "directory" | "multiple" | "taskId"))
    {
        return Err(PluginError::invalid("路径选择包含不支持的字段。"));
    }
    let flag = |key: &str| {
        object
            .get(key)
            .map(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| PluginError::invalid(format!("参数 {key} 必须是布尔值。")))
            })
            .transpose()
            .map(|value| value.unwrap_or(false))
    };
    if let Some(value) = object.get("taskId") {
        if !value
            .as_str()
            .is_some_and(|id| !id.is_empty() && id.len() <= 128)
        {
            return Err(PluginError::invalid("任务编号无效。"));
        }
    }
    Ok(PickerOptions {
        directory: flag("directory")?,
        multiple: flag("multiple")?,
    })
}

/// Shared by host-owned context pickers and the plugin path-selection API.
pub(crate) fn pick_native_paths(directory: bool, multiple: bool, image: bool) -> Vec<PathBuf> {
    let mut picker = rfd::FileDialog::new().set_title(if directory {
        "Qtools：选择目录"
    } else {
        "Qtools：选择文件"
    });
    if image {
        picker = picker.add_filter("图片", &["png", "jpg", "jpeg", "webp", "bmp", "gif"]);
    }
    match (directory, multiple) {
        (true, true) => picker.pick_folders().unwrap_or_default(),
        (true, false) => picker.pick_folder().into_iter().collect(),
        (false, true) => picker.pick_files().unwrap_or_default(),
        (false, false) => picker.pick_file().into_iter().collect(),
    }
}

struct PickerGuard {
    host: PluginHost,
    session_id: String,
}

impl Drop for PickerGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.host.core.state.lock() {
            state.path_pickers.remove(&self.session_id);
        }
    }
}

impl PluginHost {
    /// Runs on a blocking worker. Cancellation discards the result; the native
    /// dialog itself remains owned by the OS until the user closes it.
    pub fn select_paths(&self, identity: &Identity, params: &Value) -> Result<Value> {
        self.select_paths_with(identity, params, |options| {
            pick_native_paths(options.directory, options.multiple, false)
        })
    }

    fn select_paths_with(
        &self,
        identity: &Identity,
        params: &Value,
        pick: impl FnOnce(PickerOptions) -> Vec<PathBuf>,
    ) -> Result<Value> {
        let options = picker_options(params)?;
        let authorization = self.authorize(identity, PATH_PERMISSION, params)?;
        let task = self.begin_task(identity, "context.selectPaths", params)?;
        let _picker = {
            let mut state = self
                .core
                .state
                .lock()
                .map_err(|_| PluginError::new("E_INTERNAL", "路径选择器不可用。"))?;
            authorization.check_locked(&state)?;
            if !state.path_pickers.insert(identity.session_id.clone()) {
                return Err(PluginError::new("E_RATE_LIMITED", "请先完成当前路径选择。"));
            }
            PickerGuard {
                host: self.clone(),
                session_id: identity.session_id.clone(),
            }
        };
        task.check()?;
        let selected = pick(options);
        task.check()?;
        authorization.check()?;
        if selected.is_empty() {
            return Ok(Value::Null);
        }
        if selected.len() > MAX_SELECTED_PATHS {
            return Err(PluginError::new("E_TOO_LARGE", "一次最多选择 64 个路径。"));
        }
        if !options.multiple && selected.len() != 1 {
            return Err(PluginError::invalid("单选模式只能选择一个路径。"));
        }
        let mut paths = Vec::with_capacity(selected.len());
        for path in selected {
            task.check()?;
            path.to_str()
                .ok_or_else(|| PluginError::invalid("所选路径无法无损转换为字符串。"))?;
            let raw = files::display_path(&path);
            let checked = files::checked_path(&self.core, &raw, false)?;
            let metadata = checked
                .file
                .as_ref()
                .ok_or_else(|| PluginError::new("E_NOT_FOUND", "所选路径不存在。"))?
                .metadata()
                .map_err(PluginError::io)?;
            if options.directory && !metadata.is_dir() {
                return Err(PluginError::invalid("请选择目录。"));
            }
            if !options.directory && !metadata.is_file() {
                return Err(PluginError::invalid("请选择普通文件。"));
            }
            paths.push(files::display_path(&checked.path));
        }
        task.check()?;
        authorization.check()?;
        Ok(json!(paths))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: tempfile::TempDir,
        host: PluginHost,
        identity: Identity,
        directory: PathBuf,
        file: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let directory = root.path().join("用户 文件夹");
            fs::create_dir(&directory).unwrap();
            let file = directory.join("文件 example.txt");
            fs::write(&file, b"selected content").unwrap();
            let host = PluginHost::new(root.path().join("control"), vec![]).unwrap();
            Self {
                root,
                host,
                identity: Identity {
                    plugin_id: "dev.test.paths".into(),
                    package_hash: "a".repeat(64),
                    session_id: token().unwrap(),
                    declared_permissions: vec![],
                },
                directory,
                file,
            }
        }

        fn select(&self, params: Value, paths: Vec<PathBuf>) -> Result<Value> {
            self.host
                .select_paths_with(&self.identity, &params, |_| paths)
        }

        fn assert_clean(&self) {
            let state = self.host.core.state.lock().unwrap();
            assert!(state.path_pickers.is_empty());
            assert!(state.tasks.is_empty());
            assert!(state.save_files.is_empty());
            assert!(state.transfers.is_empty());
        }
    }

    #[test]
    fn path_picker_validates_flags_and_task_ids_before_opening() {
        assert_eq!(
            picker_options(&json!({})).unwrap(),
            PickerOptions::default()
        );
        assert_eq!(
            picker_options(&json!({"directory": true, "multiple": true, "taskId": "pick-1"}))
                .unwrap(),
            PickerOptions {
                directory: true,
                multiple: true
            }
        );
        for params in [
            Value::Null,
            json!([]),
            json!({"directory": "true"}),
            json!({"directory": null}),
            json!({"multiple": 1}),
            json!({"multiple": null}),
            json!({"path": "ignored"}),
            json!({"taskId": null}),
            json!({"taskId": 1}),
            json!({"taskId": ""}),
            json!({"taskId": "a".repeat(129)}),
        ] {
            assert_eq!(
                picker_options(&params).unwrap_err().code,
                "E_INVALID_PARAMS"
            );
        }
        assert_eq!(
            capability_for_method("context.selectPaths"),
            Some(PATH_PERMISSION)
        );
    }

    #[test]
    fn path_picker_returns_existing_absolute_paths_without_reading_contents_or_creating_refs() {
        let f = Fixture::new();
        assert_eq!(
            f.select(json!({}), vec![f.file.clone()]).unwrap(),
            json!([files::display_path(&fs::canonicalize(&f.file).unwrap())])
        );
        assert_eq!(
            f.select(json!({"directory": true}), vec![f.directory.clone()])
                .unwrap(),
            json!([files::display_path(
                &fs::canonicalize(&f.directory).unwrap()
            )])
        );
        let second = f.directory.join("second.bin");
        let large = fs::File::create(&second).unwrap();
        large.set_len(MAX_TRANSFER_BYTES + 1).unwrap();
        drop(large);
        assert_eq!(
            f.select(
                json!({"multiple": true}),
                vec![f.file.clone(), second.clone()]
            )
            .unwrap(),
            json!([
                files::display_path(&fs::canonicalize(&f.file).unwrap()),
                files::display_path(&fs::canonicalize(&second).unwrap())
            ])
        );
        let second_directory = f.root.path().join("另一个目录");
        fs::create_dir(&second_directory).unwrap();
        assert_eq!(
            f.select(
                json!({"directory": true, "multiple": true}),
                vec![f.directory.clone(), second_directory.clone()]
            )
            .unwrap(),
            json!([
                files::display_path(&fs::canonicalize(&f.directory).unwrap()),
                files::display_path(&fs::canonicalize(&second_directory).unwrap())
            ])
        );
        assert!(f.host.grants(&f.identity.plugin_id).is_empty());
        f.assert_clean();
    }

    #[test]
    fn path_picker_cancel_and_invalid_selections_leave_no_resources() {
        let f = Fixture::new();
        assert_eq!(f.select(json!({}), vec![]).unwrap(), Value::Null);
        for (params, paths, code) in [
            (json!({}), vec![f.directory.clone()], "E_INVALID_PARAMS"),
            (
                json!({"directory": true}),
                vec![f.file.clone()],
                "E_INVALID_PARAMS",
            ),
            (json!({}), vec![f.file.clone(); 2], "E_INVALID_PARAMS"),
            (
                json!({"multiple": true}),
                vec![f.file.clone(); 65],
                "E_TOO_LARGE",
            ),
            (
                json!({"directory": true}),
                vec![f.root.path().join("control")],
                "E_PERMISSION_DENIED",
            ),
            (
                json!({}),
                vec![f.directory.join("missing.txt")],
                "E_NOT_FOUND",
            ),
            (
                json!({}),
                vec![PathBuf::from("relative.txt")],
                "E_INVALID_PARAMS",
            ),
        ] {
            assert_eq!(f.select(params, paths).unwrap_err().code, code);
            f.assert_clean();
        }
    }

    #[cfg(windows)]
    #[test]
    fn path_picker_rejects_unpaired_utf16_without_selecting_a_replacement_name() {
        use std::{ffi::OsString, os::windows::ffi::OsStringExt};

        let f = Fixture::new();
        let mut name: Vec<u16> = "invalid-".encode_utf16().collect();
        name.push(0xd800);
        name.extend(".txt".encode_utf16());
        let selected = f.directory.join(OsString::from_wide(&name));
        let replacement = f.directory.join("invalid-\u{fffd}.txt");
        fs::write(&selected, b"selected file").unwrap();
        fs::write(&replacement, b"different file").unwrap();
        assert!(selected.to_str().is_none());
        assert_eq!(
            files::display_path(&selected),
            files::display_path(&replacement)
        );

        assert_eq!(
            f.select(json!({}), vec![selected.clone()])
                .unwrap_err()
                .code,
            "E_INVALID_PARAMS"
        );
        assert_eq!(fs::read(&selected).unwrap(), b"selected file");
        assert_eq!(fs::read(&replacement).unwrap(), b"different file");
        f.assert_clean();
    }

    #[test]
    fn path_picker_limits_one_dialog_per_session_and_releases_it_after_failure() {
        let f = Fixture::new();
        let result = f.host.select_paths_with(&f.identity, &json!({}), |_| {
            let nested = f.host.select_paths_with(&f.identity, &json!({}), |_| {
                panic!("duplicate picker opened")
            });
            assert_eq!(nested.unwrap_err().code, "E_RATE_LIMITED");
            let other = Identity {
                session_id: token().unwrap(),
                ..f.identity.clone()
            };
            assert_eq!(
                f.host
                    .select_paths_with(&other, &json!({}), |_| vec![])
                    .unwrap(),
                Value::Null
            );
            vec![]
        });
        assert_eq!(result.unwrap(), Value::Null);
        f.assert_clean();
        assert!(f.select(json!({}), vec![f.file.clone()]).is_ok());
    }

    #[test]
    fn path_picker_cancellation_and_session_changes_discard_selected_paths() {
        for operation in ["abort", "end", "suspend"] {
            let f = Fixture::new();
            let result =
                f.host
                    .select_paths_with(&f.identity, &json!({"taskId": "picker"}), |_| {
                        match operation {
                            "abort" => {
                                assert_eq!(
                                    f.host
                                        .dispatch_unobserved(
                                            &f.identity,
                                            "tasks.abort",
                                            json!({"taskId": "picker"})
                                        )
                                        .unwrap(),
                                    json!({"cancelled": true})
                                );
                            }
                            "end" => f.host.end_session(&f.identity.session_id),
                            _ => f.host.suspend_session(&f.identity.session_id),
                        }
                        vec![f.file.clone()]
                    });
            assert_eq!(result.unwrap_err().code, "E_CANCELLED");
            f.assert_clean();
        }
        let f = Fixture::new();
        f.host.suspend_session(&f.identity.session_id);
        assert_eq!(
            f.host
                .select_paths_with(&f.identity, &json!({}), |_| panic!(
                    "suspended picker opened"
                ))
                .unwrap_err()
                .code,
            "E_SUSPENDED"
        );
        f.host.end_session(&f.identity.session_id);
        assert_eq!(
            f.host
                .select_paths_with(&f.identity, &json!({}), |_| panic!("ended picker opened"))
                .unwrap_err()
                .code,
            "E_CONTEXT_EXPIRED"
        );
        f.assert_clean();
    }
}
