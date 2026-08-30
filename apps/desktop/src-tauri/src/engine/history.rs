//! Native Pi v3 session projection shared by Pi and OMP.

use super::TurnRequest;
use maxx_core::handoff::{ConversationItem, ConversationRole};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub fn pi_sessions_root(configuration: &super::launch::LaunchConfiguration, omp: bool) -> PathBuf {
    configuration
        .environment
        .get("PI_CODING_AGENT_SESSION_DIR")
        .map(|path| profile_path(path, &configuration.home))
        .unwrap_or_else(|| {
            configuration
                .environment
                .get("PI_CODING_AGENT_DIR")
                .map(|path| profile_path(path, &configuration.home))
                .unwrap_or_else(|| {
                    configuration
                        .home
                        .join(if omp { ".omp/agent" } else { ".pi/agent" })
                })
                .join("sessions")
        })
}

fn profile_path(path: &str, home: &Path) -> PathBuf {
    if path == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = path.strip_prefix("~/") {
        return home.join(rest);
    }
    let path = PathBuf::from(path);
    if path.is_absolute() {
        path
    } else {
        home.join(path)
    }
}

/// Materialize history as an official Pi SessionManager v3 JSONL session.
/// Returns the absolute session path, which both Pi's `--session` and OMP's
/// ACP `session/load` accept as their native session identifier.
pub async fn write_pi_v3_session(
    request: &TurnRequest,
    sessions_root: &Path,
) -> Result<String, String> {
    let session_id = Uuid::new_v4().to_string();
    let directory = sessions_root.join("maxx-imports");
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|error| format!("Could not create native history directory: {error}"))?;
    let path = directory.join(format!("{session_id}.jsonl"));
    // SessionManager requires an ISO string for structural metadata; message
    // ordering and model-visible timestamps use the original numeric values.
    let timestamp = "1970-01-01T00:00:00.000Z";
    let mut lines = vec![json!({
        "type": "session",
        "version": 3,
        "id": session_id,
        "timestamp": timestamp,
        "cwd": request.working_directory
    })];
    let mut parent: Option<String> = None;
    for item in &request.initial_history {
        let entry_id = Uuid::new_v4().simple().to_string()[..8].to_string();
        let timestamp_ms = (created_at(item).unix_seconds() * 1000.0).max(0.0) as i64;
        let message = match item {
            ConversationItem::Message {
                role,
                content,
                attachments,
                ..
            } => match role {
                ConversationRole::User => {
                    let mut blocks = Vec::new();
                    if !content.is_empty() {
                        blocks.push(json!({"type": "text", "text": content}));
                    }
                    blocks.extend(attachments.iter().map(|attachment| {
                        json!({"type": "text", "text": format!("[Attachment: {} at {}]", attachment.display_name, attachment.path)})
                    }));
                    json!({"role": "user", "content": blocks, "timestamp": timestamp_ms})
                }
                ConversationRole::Assistant => assistant_message(
                    vec![json!({"type": "text", "text": content})],
                    request,
                    timestamp_ms,
                    "stop",
                ),
            },
            ConversationItem::ToolCall {
                id,
                name,
                arguments,
                ..
            } => assistant_message(
                vec![json!({"type": "toolCall", "id": id, "name": name, "arguments": arguments})],
                request,
                timestamp_ms,
                "toolUse",
            ),
            ConversationItem::ToolResult {
                call_id,
                name,
                output,
                is_error,
                ..
            } => json!({
                "role": "toolResult",
                "toolCallId": call_id,
                "toolName": name,
                "content": [{"type": "text", "text": output}],
                "isError": is_error,
                "timestamp": timestamp_ms
            }),
        };
        lines.push(json!({
            "type": "message",
            "id": entry_id,
            "parentId": parent,
            "timestamp": timestamp,
            "message": message
        }));
        parent = Some(entry_id);
    }
    let encoded = lines
        .into_iter()
        .map(|line| serde_json::to_string(&line))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Could not encode native history: {error}"))?
        .join("\n")
        + "\n";
    tokio::fs::write(&path, encoded)
        .await
        .map_err(|error| format!("Could not write native history: {error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// OMP resolves ACP session IDs only inside the native directory associated
/// with the session cwd. Materialize the same v3 file in that exact layout and
/// return the header ID used by `session/load`.
pub async fn write_omp_v3_session(
    request: &TurnRequest,
    sessions_root: &Path,
    home: &Path,
) -> Result<String, String> {
    let temporary = write_pi_v3_session(request, sessions_root).await?;
    let temporary = PathBuf::from(temporary);
    let session_id = temporary
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or("Native OMP history path omitted a session ID")?
        .to_string();
    let cwd = std::fs::canonicalize(&request.working_directory)
        .unwrap_or_else(|_| PathBuf::from(&request.working_directory));
    let canonical_home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let relative = cwd.strip_prefix(&canonical_home).unwrap_or(&cwd);
    let encoded = relative
        .to_string_lossy()
        .replace(['/', '\\'], "-")
        .trim_matches('-')
        .to_string();
    let directory = sessions_root.join(format!("-{encoded}"));
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|error| format!("Could not create OMP native session directory: {error}"))?;
    let destination = directory.join(format!("1970-01-01T00-00-00-000Z_{session_id}.jsonl"));
    tokio::fs::rename(&temporary, &destination)
        .await
        .map_err(|error| format!("Could not install OMP native history: {error}"))?;
    if let Some(parent) = temporary.parent() {
        tokio::fs::remove_dir(parent).await.ok();
    }
    Ok(session_id)
}

fn assistant_message(
    content: Vec<Value>,
    request: &TurnRequest,
    timestamp: i64,
    stop_reason: &str,
) -> Value {
    json!({
        "role": "assistant",
        "content": content,
        "api": "openai-responses",
        "provider": "maxx",
        "model": request.model,
        "usage": {
            "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0,
            "totalTokens": 0, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}
        },
        "stopReason": stop_reason,
        "timestamp": timestamp
    })
}

fn created_at(item: &ConversationItem) -> maxx_core::contract::AppleDate {
    match item {
        ConversationItem::Message { created_at, .. }
        | ConversationItem::ToolCall { created_at, .. }
        | ConversationItem::ToolResult { created_at, .. } => *created_at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use maxx_core::contract::{AppleDate, ChatProvider};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn native_session_keeps_completed_tool_result_out_of_live_prompt() {
        let mut request = crate::engine::test_request(ChatProvider::Pi);
        request.prompt = "LIVE PROMPT".into();
        request.initial_history = vec![
            ConversationItem::ToolCall {
                id: "call-1".into(),
                name: "bash".into(),
                arguments: json!({"command": "sleep 3"}),
                created_at: AppleDate(1.0),
            },
            ConversationItem::ToolResult {
                id: "result-1".into(),
                call_id: "call-1".into(),
                name: "bash".into(),
                output: "finished".into(),
                is_error: false,
                created_at: AppleDate(2.0),
            },
        ];
        let root = std::env::temp_dir().join(format!("maxx-history-test-{}", Uuid::new_v4()));
        let path = write_pi_v3_session(&request, &root).await.unwrap();
        let encoded = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(encoded.contains("sleep 3"));
        assert!(encoded.contains("toolResult"));
        assert!(!encoded.contains("LIVE PROMPT"));
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    #[ignore = "requires the user's installed Pi CLI"]
    async fn live_pi_loads_the_projected_v3_session() {
        let mut request = crate::engine::test_request(ChatProvider::Pi);
        request.initial_history = vec![ConversationItem::Message {
            id: "user-1".into(),
            role: ConversationRole::User,
            content: "remember cobalt".into(),
            attachments: Vec::new(),
            created_at: AppleDate(1.0),
        }];
        let root = std::env::temp_dir().join(format!("maxx-pi-live-{}", Uuid::new_v4()));
        let path = write_pi_v3_session(&request, &root).await.unwrap();
        let configuration = super::super::launch::launch_configuration(&request.profile).unwrap();
        let mut child = tokio::process::Command::new(configuration.executable)
            .args(["--mode", "rpc", "--session", &path])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"{\"id\":\"state\",\"type\":\"get_state\"}\n")
            .await
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let response = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let line = lines.next_line().await.unwrap().unwrap();
                let value: Value = serde_json::from_str(&line).unwrap();
                if value.get("id").and_then(Value::as_str) == Some("state") {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            response
                .pointer("/data/messageCount")
                .and_then(Value::as_i64),
            Some(1)
        );
        child.kill().await.ok();
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    #[ignore = "requires the user's installed OMP CLI"]
    async fn live_omp_acp_loads_the_projected_v3_session() {
        let mut request = crate::engine::test_request(ChatProvider::Omp);
        request.initial_history = vec![ConversationItem::Message {
            id: "user-1".into(),
            role: ConversationRole::User,
            content: "remember cobalt".into(),
            attachments: Vec::new(),
            created_at: AppleDate(1.0),
        }];
        let test_home = std::env::temp_dir().join(format!("maxx-omp-live-{}", Uuid::new_v4()));
        tokio::fs::create_dir_all(&test_home).await.unwrap();
        request.profile.home_directory = Some(test_home.to_string_lossy().into_owned());
        let configuration = super::super::launch::launch_configuration(&request.profile).unwrap();
        let root = pi_sessions_root(&configuration, true);
        let session_id = write_omp_v3_session(&request, &root, &configuration.home)
            .await
            .unwrap();
        let mut child = tokio::process::Command::new(configuration.executable)
            .arg("acp")
            .envs(configuration.environment)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.as_mut().unwrap();
        stdin.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{},\"clientInfo\":{\"name\":\"maxx-test\",\"version\":\"1\"}}}\n").await.unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let initialized = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let value: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                if value.get("id").and_then(Value::as_i64) == Some(1) {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert!(initialized.get("result").is_some(), "{initialized}");
        child.stdin.as_mut().unwrap().write_all(
            format!("{{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session/load\",\"params\":{{\"sessionId\":{},\"cwd\":{},\"mcpServers\":[]}}}}\n", serde_json::to_string(&session_id).unwrap(), serde_json::to_string(&request.working_directory).unwrap()).as_bytes()
        ).await.unwrap();
        let loaded = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let value: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                if value.get("id").and_then(Value::as_i64) == Some(2) {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert!(loaded.get("result").is_some(), "{loaded}");
        child.kill().await.ok();
        tokio::fs::remove_dir_all(test_home).await.ok();
    }
}
