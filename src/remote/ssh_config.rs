use crate::valid;
use serde_json::{json, Value};

pub(super) fn parse_ssh_config(data: &str) -> Vec<String> {
    let mut names = Vec::new();
    for line in data.trim_start_matches('\u{feff}').lines() {
        let mut parts = line
            .split('#')
            .next()
            .unwrap_or("")
            .split(|c: char| c.is_whitespace() || c == '=')
            .filter(|s| !s.is_empty());
        if parts.next().is_some_and(|s| s.eq_ignore_ascii_case("host")) {
            for name in parts {
                let name = name.trim_matches('"');
                if !name.is_empty() && valid(name).is_ok() {
                    names.push(name.to_string())
                }
            }
        }
    }
    names.sort();
    names.dedup();
    names
}

pub fn aliases() -> Value {
    let names = std::env::var_os("USERPROFILE")
        .and_then(|home| {
            std::fs::read_to_string(std::path::PathBuf::from(home).join(".ssh/config")).ok()
        })
        .map(|data| parse_ssh_config(&data))
        .unwrap_or_default();
    json!(names)
}
