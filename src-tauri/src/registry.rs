use crate::model::{Entry, LaunchTarget};

/// A trusted built-in tool descriptor used by discovery, search and window creation.
/// Third-party packages are intentionally not loaded by this registry yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltinTool {
    pub id: &'static str,
    pub title: &'static str,
    pub subtitle: &'static str,
    pub aliases: &'static [&'static str],
}

pub const BUILTIN_TOOLS: &[BuiltinTool] = &[
    BuiltinTool {
        id: "json",
        title: "JSON 格式化",
        subtitle: "格式化、压缩与校验 JSON",
        aliases: &["json", "格式化"],
    },
    BuiltinTool {
        id: "time",
        title: "时间戳转换",
        subtitle: "秒、毫秒与日期时间互转",
        aliases: &["time", "timestamp", "时间"],
    },
    BuiltinTool {
        id: "calc",
        title: "计算器",
        subtitle: "支持小数、括号与四则运算",
        aliases: &["calc", "计算"],
    },
];

pub fn tool(id: &str) -> Option<&'static BuiltinTool> {
    BUILTIN_TOOLS.iter().find(|item| item.id == id)
}

pub fn entries() -> Vec<Entry> {
    BUILTIN_TOOLS
        .iter()
        .map(|tool| Entry {
            id: format!("tool:{}", tool.id),
            title: tool.title.into(),
            subtitle: tool.subtitle.into(),
            kind: "tool".into(),
            source: "builtin".into(),
            target: LaunchTarget::Tool { id: tool.id.into() },
            icon: None,
            aliases: tool.aliases.iter().map(|alias| (*alias).into()).collect(),
            hidden: false,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_ids_are_unique_and_every_descriptor_maps_to_one_builtin_entry() {
        let entries = entries();
        assert_eq!(entries.len(), BUILTIN_TOOLS.len());

        for (index, descriptor) in BUILTIN_TOOLS.iter().enumerate() {
            assert!(tool(descriptor.id).is_some());
            assert!(!BUILTIN_TOOLS[..index]
                .iter()
                .any(|other| other.id == descriptor.id));
            assert_eq!(entries[index].id, format!("tool:{}", descriptor.id));
            assert_eq!(entries[index].title, descriptor.title);
            assert_eq!(entries[index].kind, "tool");
            assert_eq!(entries[index].source, "builtin");
            assert!(matches!(
                &entries[index].target,
                LaunchTarget::Tool { id } if id == descriptor.id
            ));
        }
    }

    #[test]
    fn unknown_and_external_tool_ids_are_not_executable() {
        assert!(tool("json").is_some());
        assert!(tool("external:example").is_none());
        assert!(tool("missing").is_none());
    }
}
