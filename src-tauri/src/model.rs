use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LaunchTarget {
    Shell {
        path: String,
    },
    Url {
        url: String,
    },
    Plugin {
        plugin_id: String,
        command_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<crate::plugin::CommandMode>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub kind: String,
    pub source: String,
    pub target: LaunchTarget,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Preferences {
    pub hotkey: String,
    pub theme: String,
    pub skin: String,
    pub accent_color: String,
    pub hide_on_blur: bool,
    pub autostart: bool,
    pub pinyin: bool,
    pub file_search_enabled: bool,
    pub screen: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSize {
    pub width: f64,
    pub height: f64,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            hotkey: "Alt+Space".into(),
            theme: "system".into(),
            skin: "classic".into(),
            accent_color: "#695CDB".into(),
            hide_on_blur: true,
            autostart: false,
            pinyin: true,
            file_search_enabled: false,
            screen: "mouse".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{LaunchTarget, Preferences};

    #[test]
    fn plugin_launch_target_uses_frontend_field_names() {
        let target = LaunchTarget::Plugin {
            plugin_id: "com.example.base64".into(),
            command_id: "encode".into(),
            mode: None,
        };
        let value = serde_json::to_value(target).unwrap();

        assert_eq!(value["type"], "plugin");
        assert_eq!(value["pluginId"], "com.example.base64");
        assert_eq!(value["commandId"], "encode");
        assert!(value.get("plugin_id").is_none());
        assert!(value.get("command_id").is_none());
    }

    #[test]
    fn preferences_saved_before_appearance_options_get_new_defaults() {
        let previous = r#"{"hotkey":"Alt+Space","theme":"dark","hideOnBlur":true,"autostart":false,"pinyin":true,"screen":"mouse"}"#;
        let preferences: Preferences = serde_json::from_str(previous).unwrap();
        assert_eq!(preferences.theme, "dark");
        assert_eq!(preferences.skin, "classic");
        assert_eq!(preferences.accent_color, "#695CDB");
        assert!(!preferences.file_search_enabled);
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub scanning: bool,
    pub count: usize,
    pub updated_at: Option<u64>,
    pub error: Option<String>,
    pub shortcut_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchStatus {
    pub state: String,
    pub message: Option<String>,
}

impl FileSearchStatus {
    pub fn new(state: &str, message: Option<&str>) -> Self {
        Self {
            state: state.into(),
            message: message.map(str::to_owned),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub request_id: u64,
    pub items: Vec<Entry>,
    pub files: Vec<Entry>,
    pub files_pending: bool,
    pub file_search_status: FileSearchStatus,
    pub status: IndexStatus,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSearchResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion: Option<String>,
    pub title: String,
    pub subtitle: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSearchResponse {
    pub session_id: u64,
    pub request_id: u64,
    pub results: Vec<PluginSearchResult>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResponse {
    pub session_id: u64,
    pub request_id: u64,
    pub files: Vec<Entry>,
    pub file_search_status: FileSearchStatus,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub preferences: Preferences,
    pub status: IndexStatus,
    pub version: String,
    #[serde(default)]
    pub native_window_shadow: bool,
    #[serde(default)]
    pub main_window_size_saved: bool,
}

pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn stable_id(prefix: &str, value: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{prefix}:{:x}", Sha256::digest(value.as_bytes()))
}
