use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LaunchTarget {
    Shell { path: String },
    Url { url: String },
    Tool { id: String },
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
    pub screen: String,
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
            screen: "mouse".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Preferences;

    #[test]
    fn preferences_saved_before_appearance_options_get_new_defaults() {
        let previous = r#"{"hotkey":"Alt+Space","theme":"dark","hideOnBlur":true,"autostart":false,"pinyin":true,"screen":"mouse"}"#;
        let preferences: Preferences = serde_json::from_str(previous).unwrap();
        assert_eq!(preferences.theme, "dark");
        assert_eq!(preferences.skin, "classic");
        assert_eq!(preferences.accent_color, "#695CDB");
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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub request_id: u64,
    pub items: Vec<Entry>,
    pub status: IndexStatus,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub preferences: Preferences,
    pub status: IndexStatus,
    pub version: String,
}

pub fn builtin_tools() -> Vec<Entry> {
    [
        (
            "json",
            "JSON 格式化",
            "格式化、压缩与校验 JSON",
            vec!["json", "格式化"],
        ),
        (
            "time",
            "时间戳转换",
            "秒、毫秒与日期时间互转",
            vec!["time", "timestamp", "时间"],
        ),
        (
            "calc",
            "计算器",
            "支持小数、括号与四则运算",
            vec!["calc", "计算"],
        ),
    ]
    .into_iter()
    .map(|(id, title, subtitle, aliases)| Entry {
        id: format!("tool:{id}"),
        title: title.into(),
        subtitle: subtitle.into(),
        kind: "tool".into(),
        source: "builtin".into(),
        target: LaunchTarget::Tool { id: id.into() },
        icon: None,
        aliases: aliases.into_iter().map(String::from).collect(),
        hidden: false,
    })
    .collect()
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
