use crate::remote;
use portable_pty::PtySize;
use serde_json::Value;

/// Strongly typed routing decision for `invoke("api", { q })` requests.
/// Replaces scattered `q["op"] == "..."` string branching across the Rust host.
pub(crate) enum ApiAction<'a> {
    Aliases,
    ReadPool { host: &'a str },
    RemoteGit,
    TransferDrop,
    TransferList { host: &'a str },
    PickUploads,
    PickSaveLog { suggested_name: &'a str },
    BrowseFolder,
    Helper { host: &'a str },
}

/// Immediate non-blocking or specialized top-level `api` dispatch before `spawn_blocking`.
pub(crate) enum AsyncApiAction {
    TransferControl,
    CancelSearch,
    TrackedSearch,
    BlockingRequest,
}

impl AsyncApiAction {
    pub(crate) fn classify(q: &Value) -> Self {
        match q["op"].as_str() {
            Some("transferControl") => Self::TransferControl,
            Some("cancelSearch") => Self::CancelSearch,
            Some("search") if !q["searchId"].is_null() => Self::TrackedSearch,
            _ => Self::BlockingRequest,
        }
    }
}

impl<'a> ApiAction<'a> {
    pub(crate) fn parse(q: &'a Value) -> Result<Self, String> {
        let host = q["host"].as_str().unwrap_or("");
        crate::valid(host)?;
        Ok(match q["op"].as_str() {
            Some("aliases") => Self::Aliases,
            Some("ls" | "read" | "terminalDir") => Self::ReadPool { host },
            Some(_) if !host.is_empty() && remote::git_operation(q) => Self::RemoteGit,
            Some("transferDrop") => Self::TransferDrop,
            Some("transferList") => Self::TransferList { host },
            Some("pickUploads") => Self::PickUploads,
            Some("pickSaveLog") => Self::PickSaveLog {
                suggested_name: q["name"].as_str().unwrap_or("serial.log"),
            },
            Some("browse") => Self::BrowseFolder,
            _ => Self::Helper { host },
        })
    }
}

/// Strongly typed command parsed from `invoke("io", { q })`.
pub(crate) enum IoAction<'a> {
    ListPorts,
    PortLabels,
    Close {
        id: &'a str,
    },
    RecordStart {
        id: &'a str,
        path: String,
        append: bool,
    },
    RecordStop {
        id: &'a str,
    },
    Write {
        id: &'a str,
        text: &'a str,
    },
    Resize {
        id: &'a str,
        size: PtySize,
    },
}

pub(crate) fn parse_pty_size(q: &Value) -> PtySize {
    PtySize {
        rows: q["rows"].as_u64().unwrap_or(30).clamp(2, 500) as u16,
        cols: q["cols"].as_u64().unwrap_or(100).clamp(5, 600) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl<'a> IoAction<'a> {
    pub(crate) fn parse(q: &'a Value) -> Result<Self, String> {
        match q["op"].as_str() {
            Some("ports") => return Ok(Self::ListPorts),
            Some("portLabels") => return Ok(Self::PortLabels),
            _ => {}
        }
        let id = q["id"].as_str().ok_or("缺少会话")?;
        match q["op"].as_str() {
            Some("close") => Ok(Self::Close { id }),
            Some("recordStart") => {
                let path = q["path"]
                    .as_str()
                    .map(str::trim)
                    .filter(|p| !p.is_empty())
                    .ok_or("缺少录制文件路径")?
                    .to_owned();
                let append = q["append"].as_bool().unwrap_or(false);
                Ok(Self::RecordStart { id, path, append })
            }
            Some("recordStop") => Ok(Self::RecordStop { id }),
            _ => {
                if let Some(text) = q["text"].as_str() {
                    Ok(Self::Write { id, text })
                } else {
                    Ok(Self::Resize {
                        id,
                        size: parse_pty_size(q),
                    })
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn api_action_classifies_routes_and_validates_host() {
        assert!(matches!(
            ApiAction::parse(&json!({"op": "aliases"})).unwrap(),
            ApiAction::Aliases
        ));
        assert!(matches!(
            ApiAction::parse(&json!({"op": "ls", "host": "lab-a"})).unwrap(),
            ApiAction::ReadPool { host: "lab-a" }
        ));
        assert!(matches!(
            ApiAction::parse(&json!({"op": "status", "host": "lab-a"})).unwrap(),
            ApiAction::RemoteGit
        ));
        assert!(matches!(
            ApiAction::parse(&json!({"op": "status", "host": ""})).unwrap(),
            ApiAction::Helper { host: "" }
        ));
        assert!(matches!(
            ApiAction::parse(&json!({"op": "browse"})).unwrap(),
            ApiAction::BrowseFolder
        ));
        assert!(ApiAction::parse(&json!({"op": "ls", "host": "-oBad"})).is_err());
    }

    #[test]
    fn io_action_parses_all_variants() {
        assert!(matches!(
            IoAction::parse(&json!({"op": "ports"})).unwrap(),
            IoAction::ListPorts
        ));
        assert!(matches!(
            IoAction::parse(&json!({"op": "portLabels"})).unwrap(),
            IoAction::PortLabels
        ));
        assert!(matches!(
            IoAction::parse(&json!({"op": "close", "id": "s1"})).unwrap(),
            IoAction::Close { id: "s1" }
        ));
        assert!(matches!(
            IoAction::parse(&json!({"op": "recordStart", "id": "s1", "path": "a.log", "append": true})).unwrap(),
            IoAction::RecordStart { id: "s1", ref path, append: true } if path == "a.log"
        ));
        assert!(IoAction::parse(&json!({"op": "recordStart", "id": "s1", "path": "   "})).is_err());
        assert!(matches!(
            IoAction::parse(&json!({"id": "s1", "text": "ls\r"})).unwrap(),
            IoAction::Write { id: "s1", text: "ls\r" }
        ));
        assert!(matches!(
            IoAction::parse(&json!({"id": "s1", "rows": 40, "cols": 120})).unwrap(),
            IoAction::Resize { id: "s1", size } if size.rows == 40 && size.cols == 120
        ));
    }
}
