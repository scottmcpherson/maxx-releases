//! Port of `ACPProviderRuntime` (shared by Grok, Cursor, OpenClaw, Hermes, and OMP): ACP 1 over
//! stdio JSON-RPC. One session process per (profile, thread). A single ordered
//! loop owns the process output so notifications preceding the prompt response
//! are always delivered before the terminal, mirroring the Swift incoming
//! barrier.

use super::process::{JsonLineProcess, LaunchSpec};
use super::{
    yield_draft, yield_error, DraftSender, ProviderEngine, ReconciledSessionTurn, TurnRequest,
};
use crate::host_tools::HostToolAccess;
use async_trait::async_trait;
use maxx_core::contract::*;
use maxx_core::normalize::{normalize, NormalizerState, ProviderEventDraft};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{oneshot, watch, Mutex};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

const ACP_REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
const HERMES_DELEGATION_APPEAR_TIMEOUT: Duration = Duration::from_secs(30);
const HERMES_DELEGATION_POLL_INTERVAL: Duration = Duration::from_millis(500);
const OPENCLAW_TASK_APPEAR_TIMEOUT: Duration = Duration::from_secs(30);
const OPENCLAW_TASK_POLL_INTERVAL: Duration = Duration::from_millis(750);
const OPENCLAW_TASK_QUERY_TIMEOUT: Duration = Duration::from_secs(8);
const HERMES_MAXX_BROWSER_POLICY: &str = "Maxx Browser is the only browser-control surface available in this session. Use the maxx_browser MCP tools for every browser action. Reuse the assigned tab, observe before acting, require an observed state change after each interaction, and never launch or attach to Chrome from terminal tools.";
const HERMES_MAXX_AUTOMATION_POLICY: &str = "Maxx Automations is the only scheduling and reminder surface available in this session. For requests such as remind me, notify me later, schedule a task, or create a cron job, first use tool_describe with the exact name mcp__maxx_automations__schedule when its schema is not loaded, then call that tool. Never substitute terminal sleep, at, cron, launchd, osascript, Apple Reminders, or a harness-native scheduler, and never claim that no reminder tool exists while maxx_automations is available.";

pub struct AcpEngine {
    provider: ChatProvider,
    /// Build CLI args, including any provider-native instruction channel.
    arguments: fn(&TurnRequest) -> Result<Vec<String>, String>,
    sessions: Mutex<HashMap<(Uuid, Uuid), Arc<AcpSession>>>,
    session_by_turn: Mutex<HashMap<Uuid, (Uuid, Uuid)>>,
}

impl AcpEngine {
    pub fn grok() -> Self {
        Self {
            provider: ChatProvider::Grok,
            arguments: grok_arguments,
            sessions: Mutex::new(HashMap::new()),
            session_by_turn: Mutex::new(HashMap::new()),
        }
    }

    pub fn cursor() -> Self {
        Self {
            provider: ChatProvider::Cursor,
            arguments: cursor_arguments,
            sessions: Mutex::new(HashMap::new()),
            session_by_turn: Mutex::new(HashMap::new()),
        }
    }

    /// OpenClaw exposes its Gateway-backed agent through an ACP stdio bridge.
    /// The bridge owns its model and tool configuration at the Gateway layer.
    pub fn openclaw() -> Self {
        Self {
            provider: ChatProvider::Openclaw,
            arguments: openclaw_arguments,
            sessions: Mutex::new(HashMap::new()),
            session_by_turn: Mutex::new(HashMap::new()),
        }
    }

    /// Hermes selects its model via its own config (`hermes model`); the ACP
    /// server takes no model or effort flags.
    pub fn hermes() -> Self {
        Self {
            provider: ChatProvider::Hermes,
            arguments: hermes_arguments,
            sessions: Mutex::new(HashMap::new()),
            session_by_turn: Mutex::new(HashMap::new()),
        }
    }

    /// OMP exposes models, thinking levels, and session lifecycle through its
    /// standard ACP configuration options.
    pub fn omp() -> Self {
        Self {
            provider: ChatProvider::Omp,
            arguments: omp_arguments,
            sessions: Mutex::new(HashMap::new()),
            session_by_turn: Mutex::new(HashMap::new()),
        }
    }
}

fn cursor_arguments(request: &TurnRequest) -> Result<Vec<String>, String> {
    if request.agent_instructions.is_some() {
        return Err(
            "Cursor's ACP transport does not expose a per-session system instruction channel, so it cannot run Maxx custom agents safely."
                .into(),
        );
    }
    Ok(vec![
        "--model".into(),
        request.selected_model().unwrap_or_else(|| "auto".into()),
        "acp".into(),
    ])
}

fn grok_arguments(request: &TurnRequest) -> Result<Vec<String>, String> {
    let mut arguments = Vec::new();
    let mut rules = request.privileged_context();
    if let Some(policy) = crate::host_tools::computer_policy(&request.host_tools) {
        if !rules.is_empty() {
            rules.push_str("\n\n");
        }
        rules.push_str(policy);
    }
    if let Some(policy) = crate::host_tools::agent_coordination_policy(&request.host_tools) {
        if !rules.is_empty() {
            rules.push_str("\n\n");
        }
        rules.push_str(policy);
    }
    if !rules.is_empty() {
        arguments.extend(["--rules".into(), rules]);
    }
    if request.agent_instructions.is_some() {
        arguments.push("--no-memory".into());
    }
    arguments.push("agent".into());
    if let Some(model) = request.selected_model() {
        arguments.extend(["--model".into(), model]);
    }
    if let Some(effort) = request.selected_effort() {
        arguments.extend(["--reasoning-effort".into(), effort]);
    }
    arguments.push("stdio".into());
    Ok(arguments)
}

fn openclaw_arguments(request: &TurnRequest) -> Result<Vec<String>, String> {
    if request.agent_instructions.is_some() {
        return Err(
            "OpenClaw's ACP bridge does not expose a per-session system instruction channel, so it cannot run Maxx custom agents safely."
                .into(),
        );
    }
    Ok(vec!["acp".into()])
}

fn openclaw_model_patch(
    session_id: &str,
    requested_model: &str,
) -> Result<(String, Value), String> {
    let requested_model = requested_model.trim();
    let model = if requested_model.is_empty() || requested_model.eq_ignore_ascii_case("default") {
        None
    } else {
        if requested_model.chars().any(char::is_whitespace) {
            return Err("OpenClaw model identifiers may not contain whitespace.".into());
        }
        Some(requested_model.to_string())
    };
    let desired_state = model.clone().unwrap_or_else(|| "Default".into());
    let session_key = if session_id.contains(':') {
        session_id.to_string()
    } else {
        format!("acp-bridge:{session_id}")
    };
    Ok((desired_state, json!({"key": session_key, "model": model})))
}

fn hermes_arguments(request: &TurnRequest) -> Result<Vec<String>, String> {
    if request.agent_instructions.is_some() {
        return Err(
            "Hermes's ACP transport does not expose a per-session system instruction channel, so it cannot run Maxx custom agents safely."
                .into(),
        );
    }
    Ok(vec!["acp".into()])
}

fn omp_arguments(request: &TurnRequest) -> Result<Vec<String>, String> {
    let mut arguments = Vec::new();
    let mut instructions = request.privileged_context();
    if let Some(policy) = crate::host_tools::computer_policy(&request.host_tools) {
        if !instructions.is_empty() {
            instructions.push_str("\n\n");
        }
        instructions.push_str(policy);
    }
    if let Some(policy) = crate::host_tools::agent_coordination_policy(&request.host_tools) {
        if !instructions.is_empty() {
            instructions.push_str("\n\n");
        }
        instructions.push_str(policy);
    }
    if !instructions.is_empty() {
        arguments.extend(["--append-system-prompt".into(), instructions]);
    }
    if request.ephemeral {
        arguments.push("--no-session".into());
    }
    if request.auto_approve_tools {
        arguments.push("--auto-approve".into());
    }
    arguments.push("acp".into());
    Ok(arguments)
}

struct PendingInteraction {
    native_id: Value,
    option_by_decision: HashMap<String, String>,
    is_question: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct HermesDelegationTask {
    agent_id: String,
    goal: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct HermesDelegationLaunch {
    delegation_id: String,
    tasks: Vec<HermesDelegationTask>,
}

#[derive(Clone, Debug)]
struct HermesDelegationSnapshot {
    state: String,
    result: Option<Value>,
}

#[derive(Default)]
struct SessionState {
    process: Option<Arc<JsonLineProcess>>,
    session_id: Option<String>,
    normalizer: NormalizerState,
    pending: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    interactions: HashMap<Uuid, PendingInteraction>,
    current_turn: Option<(Uuid, DraftSender)>,
    supports_load_session: bool,
    supports_http_mcp: bool,
    current_model: Option<String>,
    current_effort: Option<String>,
    default_effort: Option<String>,
    hermes_delegations: HashMap<String, HermesDelegationLaunch>,
}

struct AcpSession {
    provider: ChatProvider,
    state: Mutex<SessionState>,
    next_id: AtomicI64,
    activity: watch::Sender<u64>,
}

#[async_trait]
impl ProviderEngine for AcpEngine {
    fn provider(&self) -> ChatProvider {
        self.provider
    }

    async fn run_turn(&self, request: TurnRequest, sink: DraftSender) {
        if !request.initial_history.is_empty() && self.provider != ChatProvider::Omp {
            yield_error(
                &sink,
                format!(
                    "{} cannot import structured Maxx history with its installed ACP harness.",
                    self.provider.display_name()
                ),
            )
            .await;
            return;
        }
        let arguments = match (self.arguments)(&request) {
            Ok(arguments) => arguments,
            Err(error) => {
                yield_error(&sink, error).await;
                return;
            }
        };
        let key = (request.provider_instance_id, request.thread_id);
        let (session, replaced) = {
            let mut sessions = self.sessions.lock().await;
            let replaced = request
                .starts_fresh_context_session()
                .then(|| sessions.remove(&key))
                .flatten();
            let session = sessions
                .entry(key)
                .or_insert_with(|| {
                    let (activity, _) = watch::channel(0);
                    Arc::new(AcpSession {
                        provider: self.provider,
                        state: Mutex::new(SessionState::default()),
                        next_id: AtomicI64::new(1),
                        activity,
                    })
                })
                .clone();
            (session, replaced)
        };
        if let Some(replaced) = replaced {
            retire_session(&replaced).await;
        }
        self.session_by_turn
            .lock()
            .await
            .insert(request.turn_id, key);
        tokio::spawn(async move {
            if let Err(error) = begin(&session, arguments, &request, sink.clone()).await {
                let mut state = session.state.lock().await;
                if state.current_turn.as_ref().is_some_and(|(id, _)| *id == request.turn_id) {
                    state.current_turn = None;
                }
                drop(state);
                yield_error(&sink, error).await;
            }
        });
    }

    async fn cancel(&self, turn_id: Uuid) {
        let key = { self.session_by_turn.lock().await.get(&turn_id).copied() };
        let Some(key) = key else { return };
        let session = { self.sessions.lock().await.get(&key).cloned() };
        let Some(session) = session else { return };
        let (process, session_id, sink) = {
            let state = session.state.lock().await;
            if state.current_turn.as_ref().map(|(id, _)| *id) != Some(turn_id) {
                return;
            }
            (
                state.process.clone(),
                state.session_id.clone(),
                state.current_turn.as_ref().map(|(_, sink)| sink.clone()),
            )
        };
        let cancelled = match (&process, &session_id) {
            (Some(process), Some(session_id)) => process
                .send(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": {"sessionId": session_id}
                }))
                .await
                .is_ok(),
            _ => false,
        };
        if cancelled {
            let session = session.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                force_cancel(&session, turn_id).await;
            });
        } else if let Some(sink) = sink {
            session.state.lock().await.current_turn = None;
            yield_draft(
                &sink,
                ProviderEventDraft::Terminal(ProviderTurnTerminalState::Cancelled),
            )
            .await;
        }
    }

    async fn resolve(
        &self,
        request_id: Uuid,
        decision: RuntimeInteractionDecision,
    ) -> Result<(), String> {
        let sessions: Vec<Arc<AcpSession>> = self.sessions.lock().await.values().cloned().collect();
        for session in sessions {
            let entry = {
                let mut state = session.state.lock().await;
                match state.interactions.remove(&request_id) {
                    Some(interaction) => Some((interaction, state.process.clone())),
                    None => None,
                }
            };
            let Some((interaction, process)) = entry else {
                continue;
            };
            let process = process.ok_or_else(|| {
                format!(
                    "The {} request is no longer actionable.",
                    session.provider.display_name()
                )
            })?;

            let result = if interaction.is_question && decision.kind.is_none() {
                let mut answers: HashMap<String, Vec<String>> = HashMap::new();
                for value in &decision.selected_option_ids {
                    if let Some((question, answer)) = value.split_once(':') {
                        answers
                            .entry(question.to_string())
                            .or_default()
                            .push(answer.to_string());
                    }
                }
                for (question, answer) in &decision.text_answers {
                    answers.insert(question.clone(), vec![answer.clone()]);
                }
                json!({"answers": answers})
            } else if decision.kind == Some(RuntimeDecisionKind::Cancel) {
                json!({"outcome": {"outcome": "cancelled"}})
            } else {
                let option_id = decision
                    .selected_option_ids
                    .first()
                    .cloned()
                    .or_else(|| {
                        decision.kind.and_then(|kind| {
                            interaction
                                .option_by_decision
                                .get(decision_key(kind))
                                .cloned()
                        })
                    })
                    .or_else(|| interaction.option_by_decision.get("deny").cloned())
                    .ok_or("The ACP agent did not provide a compatible permission option.")?;
                json!({"outcome": {"outcome": "selected", "optionId": option_id}})
            };
            return process
                .send(&json!({"jsonrpc": "2.0", "id": interaction.native_id, "result": result}))
                .await;
        }
        Err(format!(
            "The {} request is no longer actionable.",
            self.provider.display_name()
        ))
    }

    async fn reconcile_session(
        &self,
        request: TurnRequest,
    ) -> Result<Option<Vec<ReconciledSessionTurn>>, String> {
        let session_id = request.session_id.as_deref().ok_or_else(|| {
            format!(
                "The {} session has not been established yet.",
                self.provider.display_name()
            )
        })?;
        let configuration = super::launch::launch_configuration(&request.profile)?;
        let turns = match self.provider {
            ChatProvider::Grok => {
                let grok_home = configuration
                    .environment
                    .get("GROK_HOME")
                    .map(|path| profile_path(path, &configuration.home))
                    .unwrap_or_else(|| configuration.home.join(".grok"));
                let path = find_grok_updates(&grok_home, session_id).await?;
                read_grok_updates(&path, session_id).await?
            }
            ChatProvider::Hermes => {
                let hermes_home = configuration
                    .environment
                    .get("HERMES_HOME")
                    .map(|path| profile_path(path, &configuration.home))
                    .unwrap_or_else(|| configuration.home.join(".hermes"));
                read_hermes_session(&hermes_home.join("state.db"), session_id).await?
            }
            ChatProvider::Cursor => {
                let path = find_cursor_transcript(
                    &configuration.home.join(".cursor/projects"),
                    session_id,
                )
                .await?;
                read_cursor_transcript(&path, session_id).await?
            }
            _ => return Ok(None),
        };
        Ok(Some(turns))
    }

    async fn release_thread(&self, provider_instance_id: Uuid, thread_id: Uuid) {
        let key = (provider_instance_id, thread_id);
        let session = self.sessions.lock().await.remove(&key);
        self.session_by_turn
            .lock()
            .await
            .retain(|_, route| *route != key);
        if let Some(session) = session {
            retire_session(&session).await;
        }
    }

    async fn discard_ephemeral_thread(
        &self,
        provider_instance_id: Uuid,
        thread_id: Uuid,
        profile: &maxx_core::persist::ProviderProfile,
        native_session_id: Option<&str>,
    ) {
        self.release_thread(provider_instance_id, thread_id).await;
        if matches!(self.provider, ChatProvider::Omp | ChatProvider::Openclaw) {
            // OMP was launched with --no-session. OpenClaw's isolated
            // acp-bridge sessions are Gateway-owned and pruned there; neither
            // provider exposes a CLI history-deletion command.
            return;
        }
        let Some(session_id) = native_session_id else {
            return;
        };
        if let Err(error) = discard_acp_session(self.provider, profile, session_id).await {
            log::warn!(
                "could not discard ephemeral {} session {session_id}: {error}",
                self.provider.display_name()
            );
        }
    }

    async fn shutdown(&self) {
        let sessions: Vec<Arc<AcpSession>> =
            self.sessions.lock().await.drain().map(|(_, s)| s).collect();
        self.session_by_turn.lock().await.clear();
        for session in sessions {
            retire_session(&session).await;
        }
    }
}

fn profile_path(path: &str, home: &std::path::Path) -> PathBuf {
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

fn acp_cleanup_arguments(provider: ChatProvider, session_id: &str) -> Option<Vec<String>> {
    match provider {
        ChatProvider::Grok => Some(vec!["sessions".into(), "delete".into(), session_id.into()]),
        ChatProvider::Hermes => Some(vec![
            "sessions".into(),
            "delete".into(),
            "--yes".into(),
            session_id.into(),
        ]),
        _ => None,
    }
}

async fn discard_acp_session(
    provider: ChatProvider,
    profile: &maxx_core::persist::ProviderProfile,
    session_id: &str,
) -> Result<(), String> {
    let configuration = super::launch::launch_configuration(profile)?;
    if provider == ChatProvider::Cursor {
        return discard_cursor_session(&configuration.home.join(".cursor/projects"), session_id)
            .await;
    }
    let arguments = acp_cleanup_arguments(provider, session_id).ok_or_else(|| {
        format!(
            "{} has no session cleanup command.",
            provider.display_name()
        )
    })?;
    let status = tokio::process::Command::new(&configuration.executable)
        .args(arguments)
        .current_dir(std::env::temp_dir())
        .envs(configuration.environment)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .await
        .map_err(|error| format!("Could not start the session cleanup command: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("session cleanup exited with {status}"))
    }
}

async fn discard_cursor_session(
    projects_root: &std::path::Path,
    session_id: &str,
) -> Result<(), String> {
    let transcript = find_cursor_transcript(projects_root, session_id).await?;
    let session_directory = transcript
        .parent()
        .filter(|directory| {
            directory.file_name().and_then(|name| name.to_str()) == Some(session_id)
        })
        .ok_or("Cursor returned an unexpected transcript location.")?;
    tokio::fs::remove_dir_all(session_directory)
        .await
        .map_err(|error| format!("Could not delete Cursor session history: {error}"))
}

struct NativeTurnDraft {
    native_id: String,
    started_at: AppleDate,
    user_content: String,
    assistant_parts: Vec<String>,
}

fn finish_native_turn(
    turns: &mut Vec<ReconciledSessionTurn>,
    current: &mut Option<NativeTurnDraft>,
) {
    let Some(turn) = current.take() else {
        return;
    };
    if turn.user_content.trim().is_empty() {
        return;
    }
    turns.push(ReconciledSessionTurn {
        native_id: turn.native_id,
        started_at: turn.started_at,
        user_content: turn.user_content,
        assistant_content: turn.assistant_parts.join("\n\n").trim().to_owned(),
    });
}

async fn read_hermes_session(
    path: &std::path::Path,
    session_id: &str,
) -> Result<Vec<ReconciledSessionTurn>, String> {
    let path = path.to_path_buf();
    let session_id = session_id.to_owned();
    tokio::task::spawn_blocking(move || {
        use rusqlite::{Connection, OpenFlags};

        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| {
            format!(
                "provider.session.not-found: Could not open Hermes session store {}: {error}",
                path.display()
            )
        })?;
        let exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
                [&session_id],
                |row| row.get(0),
            )
            .map_err(|error| format!("Could not find the Hermes session: {error}"))?;
        if !exists {
            return Err(
                "provider.session.not-found: The saved Hermes session is no longer available."
                    .into(),
            );
        }

        let mut statement = connection
            .prepare(
                "SELECT id, role, content, timestamp
                 FROM messages
                 WHERE session_id = ?1 AND active = 1
                   AND role IN ('user', 'assistant')
                 ORDER BY id",
            )
            .map_err(|error| format!("Could not read Hermes session messages: {error}"))?;
        let rows = statement
            .query_map([&session_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    row.get::<_, f64>(3)?,
                ))
            })
            .map_err(|error| format!("Could not query Hermes session messages: {error}"))?;

        let mut turns = Vec::new();
        let mut current = None;
        for row in rows {
            let (id, role, content, timestamp) =
                row.map_err(|error| format!("Could not decode Hermes session message: {error}"))?;
            let content = content.trim().to_owned();
            match role.as_str() {
                "user" if !content.is_empty() => {
                    finish_native_turn(&mut turns, &mut current);
                    current = Some(NativeTurnDraft {
                        native_id: format!("hermes-message-{id}"),
                        started_at: AppleDate::from_unix_seconds(timestamp),
                        user_content: content,
                        assistant_parts: Vec::new(),
                    });
                }
                "assistant" if !content.is_empty() => {
                    if let Some(turn) = &mut current {
                        turn.assistant_parts.push(content);
                    }
                }
                _ => {}
            }
        }
        finish_native_turn(&mut turns, &mut current);
        Ok(turns)
    })
    .await
    .map_err(|error| format!("Hermes session reader stopped unexpectedly: {error}"))?
}

async fn find_cursor_transcript(
    projects_root: &std::path::Path,
    session_id: &str,
) -> Result<PathBuf, String> {
    let session_id = Uuid::parse_str(session_id)
        .map_err(|_| "provider.session.not-found: The saved Cursor session ID is invalid.")?
        .to_string();
    let mut projects = tokio::fs::read_dir(projects_root).await.map_err(|error| {
        format!(
            "provider.session.not-found: Could not read Cursor projects in {}: {error}",
            projects_root.display()
        )
    })?;
    while let Some(project) = projects
        .next_entry()
        .await
        .map_err(|error| format!("Could not inspect Cursor projects: {error}"))?
    {
        if !project
            .file_type()
            .await
            .map_err(|error| format!("Could not inspect Cursor project storage: {error}"))?
            .is_dir()
        {
            continue;
        }
        let candidate = project
            .path()
            .join("agent-transcripts")
            .join(&session_id)
            .join(format!("{session_id}.jsonl"));
        if tokio::fs::try_exists(&candidate)
            .await
            .map_err(|error| format!("Could not inspect Cursor transcript: {error}"))?
        {
            return Ok(candidate);
        }
    }
    Err("provider.session.not-found: The saved Cursor session is no longer available.".into())
}

fn cursor_message_role(value: &Value) -> Option<&str> {
    value
        .pointer("/message/role")
        .or_else(|| value.get("role"))
        .or_else(|| value.get("type"))
        .and_then(Value::as_str)
        .filter(|role| matches!(*role, "user" | "assistant"))
}

fn cursor_message_text(value: &Value) -> Option<String> {
    let content = value
        .pointer("/message/content")
        .or_else(|| value.get("content"))?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| {
                block
                    .get("type")
                    .and_then(Value::as_str)
                    .is_none_or(|kind| kind == "text")
            })
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(block) => block.get("text")?.as_str()?.to_owned(),
        _ => return None,
    };
    let text = text.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

fn cursor_message_timestamp(value: &Value) -> AppleDate {
    for pointer in [
        "/timestamp",
        "/created_at",
        "/createdAt",
        "/message/timestamp",
    ] {
        let Some(timestamp) = value.pointer(pointer) else {
            continue;
        };
        if let Some(seconds) = timestamp.as_f64() {
            return AppleDate::from_unix_seconds(if seconds > 10_000_000_000.0 {
                seconds / 1_000.0
            } else {
                seconds
            });
        }
        if let Some(value) = timestamp.as_str() {
            if let Ok(parsed) = value.parse::<jiff::Timestamp>() {
                return AppleDate::from_unix_seconds(parsed.as_millisecond() as f64 / 1_000.0);
            }
        }
    }
    AppleDate::now()
}

fn cursor_user_content(content: String) -> String {
    let trimmed = content.trim();
    trimmed
        .strip_prefix("<user_query>")
        .and_then(|content| content.strip_suffix("</user_query>"))
        .map(str::trim)
        .unwrap_or(trimmed)
        .to_owned()
}

async fn read_cursor_transcript(
    path: &std::path::Path,
    session_id: &str,
) -> Result<Vec<ReconciledSessionTurn>, String> {
    let file = tokio::fs::File::open(path).await.map_err(|error| {
        format!(
            "Could not open Cursor transcript {}: {error}",
            path.display()
        )
    })?;
    let mut lines = BufReader::new(file).lines();
    let mut turns = Vec::new();
    let mut current = None;
    let mut line_number = 0usize;
    while let Some(line) = lines.next_line().await.map_err(|error| {
        format!(
            "Could not read Cursor transcript {}: {error}",
            path.display()
        )
    })? {
        line_number += 1;
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(&line).map_err(|error| {
            format!(
                "Cursor transcript {} contains invalid JSON on line {line_number}: {error}",
                path.display()
            )
        })?;
        let (Some(role), Some(content)) =
            (cursor_message_role(&value), cursor_message_text(&value))
        else {
            continue;
        };
        match role {
            "user" => {
                finish_native_turn(&mut turns, &mut current);
                current = Some(NativeTurnDraft {
                    native_id: format!("cursor-{session_id}-line-{line_number}"),
                    started_at: cursor_message_timestamp(&value),
                    user_content: cursor_user_content(content),
                    assistant_parts: Vec::new(),
                });
            }
            "assistant" => {
                if let Some(turn) = &mut current {
                    turn.assistant_parts.push(content);
                }
            }
            _ => {}
        }
    }
    finish_native_turn(&mut turns, &mut current);
    Ok(turns)
}

async fn find_grok_updates(
    grok_home: &std::path::Path,
    session_id: &str,
) -> Result<PathBuf, String> {
    let session_id = Uuid::parse_str(session_id)
        .map_err(|_| "provider.session.not-found: The saved Grok session ID is invalid.")?;
    let sessions_root = grok_home.join("sessions");
    let mut workspaces = tokio::fs::read_dir(&sessions_root).await.map_err(|error| {
        format!(
            "provider.session.not-found: Could not read Grok sessions in {}: {error}",
            sessions_root.display()
        )
    })?;
    while let Some(workspace) = workspaces
        .next_entry()
        .await
        .map_err(|error| format!("Could not inspect Grok sessions: {error}"))?
    {
        if !workspace
            .file_type()
            .await
            .map_err(|error| format!("Could not inspect Grok session storage: {error}"))?
            .is_dir()
        {
            continue;
        }
        let candidate = workspace
            .path()
            .join(session_id.to_string())
            .join("updates.jsonl");
        if tokio::fs::try_exists(&candidate).await.map_err(|error| {
            format!(
                "Could not inspect Grok session {}: {error}",
                candidate.display()
            )
        })? {
            return Ok(candidate);
        }
    }
    Err("provider.session.not-found: The saved Grok session is no longer available.".into())
}

struct GrokTurnDraft {
    native_id: String,
    started_at: AppleDate,
    user_content: String,
    assistant_parts: Vec<String>,
    assistant_stream: Option<String>,
}

#[derive(Default)]
struct GrokTranscript {
    turns: Vec<ReconciledSessionTurn>,
    current: Option<GrokTurnDraft>,
}

impl GrokTranscript {
    fn ingest(&mut self, value: &Value, session_id: &str) {
        let params = match value.get("params") {
            Some(params) if params.get("sessionId").and_then(Value::as_str) == Some(session_id) => {
                params
            }
            _ => return,
        };
        let update = match params.get("update") {
            Some(update) => update,
            None => return,
        };
        match update.get("sessionUpdate").and_then(Value::as_str) {
            Some("user_message_chunk") => {
                let Some(text) = grok_update_text(update) else {
                    return;
                };
                self.finish_current();
                let native_id = params
                    .pointer("/_meta/eventId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("grok-user-{}", self.turns.len()));
                self.current = Some(GrokTurnDraft {
                    native_id,
                    started_at: grok_update_timestamp(value, params),
                    user_content: text,
                    assistant_parts: Vec::new(),
                    assistant_stream: None,
                });
            }
            Some("agent_message_chunk") => {
                let Some(text) = grok_update_text(update) else {
                    return;
                };
                let Some(current) = &mut self.current else {
                    return;
                };
                let stream = params
                    .pointer("/_meta/streamStartMs")
                    .map(Value::to_string)
                    .or_else(|| {
                        params
                            .pointer("/_meta/promptId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    });
                if current.assistant_stream == stream && !current.assistant_parts.is_empty() {
                    current.assistant_parts.last_mut().unwrap().push_str(&text);
                } else {
                    current.assistant_stream = stream;
                    current.assistant_parts.push(text);
                }
            }
            Some("turn_completed") => self.finish_current(),
            _ => {}
        }
    }

    fn finish_current(&mut self) {
        let Some(turn) = self.current.take() else {
            return;
        };
        if turn.user_content.trim().is_empty() {
            return;
        }
        self.turns.push(ReconciledSessionTurn {
            native_id: turn.native_id,
            started_at: turn.started_at,
            user_content: turn.user_content,
            assistant_content: turn.assistant_parts.join("\n\n").trim().to_owned(),
        });
    }

    fn finish(mut self) -> Vec<ReconciledSessionTurn> {
        self.finish_current();
        self.turns
    }
}

fn grok_update_text(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    let text = match content {
        Value::String(text) => text.trim().to_owned(),
        Value::Object(content) if content.get("type").and_then(Value::as_str) == Some("text") => {
            content.get("text")?.as_str()?.to_owned()
        }
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    (!text.trim().is_empty()).then_some(text)
}

fn grok_update_timestamp(value: &Value, params: &Value) -> AppleDate {
    if let Some(milliseconds) = params
        .pointer("/_meta/agentTimestampMs")
        .and_then(Value::as_f64)
    {
        return AppleDate::from_unix_seconds(milliseconds / 1_000.0);
    }
    value
        .get("timestamp")
        .and_then(Value::as_f64)
        .map(|seconds| {
            AppleDate::from_unix_seconds(if seconds > 10_000_000_000.0 {
                seconds / 1_000.0
            } else {
                seconds
            })
        })
        .unwrap_or_else(AppleDate::now)
}

async fn read_grok_updates(
    path: &std::path::Path,
    session_id: &str,
) -> Result<Vec<ReconciledSessionTurn>, String> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|error| format!("Could not open Grok session {}: {error}", path.display()))?;
    let mut lines = BufReader::new(file).lines();
    let mut transcript = GrokTranscript::default();
    let mut line_number = 0usize;
    while let Some(line) = lines
        .next_line()
        .await
        .map_err(|error| format!("Could not read Grok session {}: {error}", path.display()))?
    {
        line_number += 1;
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(&line).map_err(|error| {
            format!(
                "Grok session {} contains invalid JSON on line {line_number}: {error}",
                path.display()
            )
        })?;
        transcript.ingest(&value, session_id);
    }
    Ok(transcript.finish())
}

async fn retire_session(session: &Arc<AcpSession>) {
    let (process, sink) = {
        let mut state = session.state.lock().await;
        for (_, sender) in state.pending.drain() {
            let _ = sender.send(Err("shutdown".into()));
        }
        state.interactions.clear();
        state.session_id = None;
        state.current_model = None;
        state.current_effort = None;
        state.default_effort = None;
        state.hermes_delegations.clear();
        state.normalizer = NormalizerState::default();
        state.supports_load_session = false;
        state.supports_http_mcp = false;
        (
            state.process.take(),
            state.current_turn.take().map(|(_, sink)| sink),
        )
    };
    if let Some(sink) = sink {
        yield_draft(
            &sink,
            ProviderEventDraft::Terminal(ProviderTurnTerminalState::Cancelled),
        )
        .await;
    }
    if let Some(process) = process {
        process.shutdown().await;
    }
}

fn decision_key(kind: RuntimeDecisionKind) -> &'static str {
    match kind {
        RuntimeDecisionKind::Approve => "approve",
        RuntimeDecisionKind::ApproveForSession => "approveForSession",
        RuntimeDecisionKind::Deny => "deny",
        RuntimeDecisionKind::Cancel => "cancel",
    }
}

async fn begin(
    session: &Arc<AcpSession>,
    arguments: Vec<String>,
    request: &TurnRequest,
    sink: DraftSender,
) -> Result<(), String> {
    {
        let mut state = session.state.lock().await;
        if state.current_turn.is_some() {
            return Err(format!(
                "{} already has an active turn in this session.",
                session.provider.display_name()
            ));
        }
        state.hermes_delegations.clear();
        state.current_turn = Some((request.turn_id, sink.clone()));
    }

    let imported_session = if session.provider == ChatProvider::Omp
        && request.session_id.is_none()
        && !request.initial_history.is_empty()
    {
        let configuration = super::launch::launch_configuration(&request.profile)?;
        let root = super::history::pi_sessions_root(&configuration, true);
        Some(super::history::write_omp_v3_session(request, &root, &configuration.home).await?)
    } else {
        None
    };

    let needs_process = session.state.lock().await.process.is_none();
    if needs_process {
        let configuration = super::launch::launch_configuration(&request.profile)?;
        if session.provider == ChatProvider::Cursor {
            super::launch::verify_cursor_acp(&configuration).await?;
        }
        let mut environment = configuration.environment;
        configure_acp_environment(session.provider, &request.host_tools, &mut environment);
        let process = JsonLineProcess::spawn(&LaunchSpec {
            executable: configuration.executable.to_string_lossy().to_string(),
            arguments,
            working_directory: Some(request.working_directory.clone()),
            environment,
        })?;
        session.state.lock().await.process = Some(process.clone());
        spawn_reader(session.clone(), process);

        let init = rpc_request(
            session,
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": {"readTextFile": false, "writeTextFile": false},
                    "terminal": false
                },
                "clientInfo": {"name": "maxx", "title": "Maxx", "version": "1.0"}
            }),
        )
        .await?;
        let version = init.get("protocolVersion").and_then(Value::as_i64);
        if version != Some(1) {
            return Err(format!(
                "{} negotiated ACP protocol {}; Maxx Provider Runtime v1 requires ACP 1.",
                session.provider.display_name(),
                version
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "unknown".into())
            ));
        }
        if session.provider == ChatProvider::Cursor {
            rpc_request(session, "authenticate", json!({"methodId": "cursor_login"}))
                .await
                .map_err(|error| format!("Cursor CLI authentication failed: {error}"))?;
        }
        let supports_load = init
            .get("agentCapabilities")
            .and_then(Value::as_object)
            .and_then(|c| c.get("loadSession"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let supports_http_mcp = init
            .get("agentCapabilities")
            .and_then(Value::as_object)
            .and_then(|capabilities| capabilities.get("mcpCapabilities"))
            .and_then(Value::as_object)
            .and_then(|capabilities| capabilities.get("http"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut state = session.state.lock().await;
        state.supports_load_session = supports_load;
        state.supports_http_mcp = supports_http_mcp;
        drop(state);
    }

    // Establish the ACP session (new or load), then prompt.
    let existing_session = session.state.lock().await.session_id.clone();
    let (session_id, created_new_session) = if let Some(id) = existing_session {
        (id, false)
    } else {
        let supports_http_mcp = session.state.lock().await.supports_http_mcp;
        let mcp_servers =
            acp_session_mcp_servers(session.provider, &request.host_tools, supports_http_mcp);
        let mut params = json!({
            "cwd": request.working_directory,
            "mcpServers": mcp_servers
        });
        let method = if let Some(saved) = imported_session.as_ref().or(request.session_id.as_ref())
        {
            let supported = session.state.lock().await.supports_load_session;
            if !supported {
                return Err(format!(
                    "provider.session.not-found: {} ACP does not advertise session loading.",
                    session.provider.display_name()
                ));
            }
            params["sessionId"] = Value::String(saved.clone());
            "session/load"
        } else {
            "session/new"
        };
        let response = rpc_request(session, method, params).await?;
        let current_model =
            acp_current_model(&response).or_else(|| acp_config_current(&response, "model"));
        let current_effort = acp_config_current(&response, "thinking");
        if let Some(result) = response.as_object() {
            // Remember the active model's context window (Grok advertises it
            // per model) so prompt-response usage can report `used / max`.
            maxx_core::normalize::capture_acp_context_window(
                result,
                &mut session.state.lock().await.normalizer,
            );
        }
        let id = response
            .get("sessionId")
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| imported_session.clone())
            .or_else(|| request.session_id.clone())
            .ok_or_else(|| format!("{method} omitted result.sessionId"))?;
        {
            let mut state = session.state.lock().await;
            state.session_id = Some(id.clone());
            state.normalizer.session_id = Some(id.clone());
            state.current_model = current_model;
            state.current_effort = current_effort.clone();
            state.default_effort = current_effort;
        }
        yield_draft(&sink, ProviderEventDraft::SessionUpdated(id.clone())).await;
        yield_draft(
            &sink,
            ProviderEventDraft::Status(format!(
                "{} session ready",
                session.provider.display_name()
            )),
        )
        .await;
        (id, method == "session/new")
    };

    if session.provider == ChatProvider::Openclaw {
        ensure_openclaw_model(session, request, &session_id, created_new_session).await?;
    }

    // Hermes takes no model flag at launch; use the ACP model-selection
    // extension only when the requested model actually changed. Hermes
    // rebuilds its AIAgent during `session/set_model`, so dynamically attached
    // MCP toolsets must be reattached afterward via the standard session/load
    // request. Temporarily unbinding the session drops Hermes's history replay
    // notifications while keeping the provider-owned history intact.
    if session.provider == ChatProvider::Hermes {
        if let Some(model) = request.selected_model() {
            let current_model = session.state.lock().await.current_model.clone();
            if current_model.as_deref() != Some(model.as_str()) {
                rpc_request(
                    session,
                    "session/set_model",
                    json!({"sessionId": session_id, "modelId": model}),
                )
                .await
                .map_err(|error| format!("Hermes could not switch to {model}: {error}"))?;

                if !request.host_tools.is_empty() {
                    let supports_load = session.state.lock().await.supports_load_session;
                    if !supports_load {
                        return Err(
                            "Hermes changed models but cannot reload its browser MCP toolset."
                                .into(),
                        );
                    }
                    let supports_http_mcp = session.state.lock().await.supports_http_mcp;
                    {
                        let mut state = session.state.lock().await;
                        state.session_id = None;
                    }
                    let reattach = rpc_request(
                        session,
                        "session/load",
                        json!({
                            "cwd": request.working_directory,
                            "sessionId": session_id,
                            "mcpServers": acp_mcp_servers(
                                &request.host_tools,
                                supports_http_mcp,
                            )
                        }),
                    )
                    .await;
                    {
                        let mut state = session.state.lock().await;
                        state.session_id = Some(session_id.clone());
                        state.normalizer.session_id = Some(session_id.clone());
                    }
                    reattach.map_err(|error| {
                        format!("Hermes could not restore browser tools after switching to {model}: {error}")
                    })?;
                }
                session.state.lock().await.current_model = Some(model);
            }
        }
    }

    if session.provider == ChatProvider::Omp {
        if let Some(model) = request.selected_model() {
            let current_model = session.state.lock().await.current_model.clone();
            if current_model.as_deref() != Some(model.as_str()) {
                let response = rpc_request(
                    session,
                    "session/set_config_option",
                    json!({"sessionId": session_id, "configId": "model", "value": model}),
                )
                .await
                .map_err(|error| format!("OMP could not switch to {model}: {error}"))?;
                let mut state = session.state.lock().await;
                state.current_model = acp_config_current(&response, "model").or(Some(model));
                let default_effort = acp_config_current(&response, "thinking");
                state.current_effort = default_effort.clone();
                state.default_effort = default_effort;
            }
        }
        let selected_effort = request.selected_effort();
        let (current_effort, default_effort) = {
            let state = session.state.lock().await;
            (state.current_effort.clone(), state.default_effort.clone())
        };
        if let Some(effort) = selected_effort.clone().or(default_effort) {
            if current_effort.as_deref() != Some(effort.as_str()) {
                let response = rpc_request(
                    session,
                    "session/set_config_option",
                    json!({"sessionId": session_id, "configId": "thinking", "value": effort}),
                )
                .await
                .map_err(|error| {
                    if selected_effort.is_some() {
                        format!("OMP could not set thinking to {effort}: {error}")
                    } else {
                        format!("OMP could not restore default thinking {effort}: {error}")
                    }
                })?;
                session.state.lock().await.current_effort =
                    acp_config_current(&response, "thinking").or(Some(effort));
            }
        }
    }

    yield_draft(
        &sink,
        ProviderEventDraft::Status(session.provider.working_status()),
    )
    .await;
    let mut prompt = Vec::new();
    if !request.prompt.is_empty() {
        prompt.push(json!({"type": "text", "text": request.prompt}));
    }
    for image in crate::attachments::encode_images(&request.attachments)? {
        prompt.push(json!({"type": "image", "data": image.data, "mimeType": image.mime_type}));
    }
    let response = rpc_request(
        session,
        "session/prompt",
        json!({
            "sessionId": session_id,
            "prompt": prompt
        }),
    )
    .await?;

    if session.provider == ChatProvider::Hermes {
        monitor_hermes_delegations(session, request, &session_id, &sink).await?;
    }

    if session.provider == ChatProvider::Openclaw {
        monitor_openclaw_tasks(session, request, &session_id, &sink).await?;
    }

    // Reuse the normalizer's stop-reason mapping (including a pending failed
    // terminal from a provider-error chunk).
    let wrapped = json!({"result": response});
    let line = serde_json::to_vec(&wrapped).map_err(|e| e.to_string())?;
    let drafts = {
        let mut state = session.state.lock().await;
        let drafts =
            normalize(&line, session.provider, &mut state.normalizer).map_err(|e| e.to_string())?;
        state.current_turn = None;
        drafts
    };
    let mut yielded_terminal = false;
    for draft in drafts {
        if matches!(
            draft,
            ProviderEventDraft::Terminal(_) | ProviderEventDraft::Completed
        ) {
            yielded_terminal = true;
        }
        yield_draft(&sink, draft).await;
    }
    if !yielded_terminal {
        yield_draft(&sink, ProviderEventDraft::Completed).await;
    }
    Ok(())
}

fn hermes_delegation_launch(value: &Value) -> Option<HermesDelegationLaunch> {
    let update = value.pointer("/params/update")?.as_object()?;
    let tool_call_id = update.get("toolCallId")?.as_str()?;
    let output = update.get("rawOutput")?;
    let output = match output {
        Value::String(output) => output.clone(),
        Value::Object(output) => Value::Object(output.clone()).to_string(),
        _ => return None,
    };
    hermes_delegation_launch_from_output(tool_call_id, &output)
}

fn hermes_delegation_launch_from_output(
    tool_call_id: &str,
    output: &str,
) -> Option<HermesDelegationLaunch> {
    let output = serde_json::from_str::<Value>(output).ok()?;
    let output = output.as_object()?;
    if output.get("status").and_then(Value::as_str) != Some("dispatched") {
        return None;
    }
    let delegation_id = output.get("delegation_id")?.as_str()?.to_owned();
    let goals = output.get("goals")?.as_array()?;
    let tasks = goals
        .iter()
        .enumerate()
        .filter_map(|(index, goal)| {
            let goal = goal.as_str()?.trim();
            (!goal.is_empty()).then(|| HermesDelegationTask {
                agent_id: if index == 0 {
                    tool_call_id.to_owned()
                } else {
                    format!("{tool_call_id}:{index}")
                },
                goal: goal.to_owned(),
            })
        })
        .collect::<Vec<_>>();
    (!tasks.is_empty()).then_some(HermesDelegationLaunch {
        delegation_id,
        tasks,
    })
}

fn hermes_delegation_launch_from_drafts(
    drafts: &[ProviderEventDraft],
) -> Option<HermesDelegationLaunch> {
    drafts.iter().find_map(|draft| {
        let ProviderEventDraft::Payload {
            item_id: Some(tool_call_id),
            payload,
            ..
        } = draft
        else {
            return None;
        };
        let output = payload.output.as_deref().or_else(|| {
            payload
                .tool
                .as_ref()
                .and_then(|tool| tool.output.as_deref())
        })?;
        hermes_delegation_launch_from_output(tool_call_id, output)
    })
}

async fn monitor_hermes_delegations(
    session: &Arc<AcpSession>,
    request: &TurnRequest,
    session_id: &str,
    sink: &DraftSender,
) -> Result<(), String> {
    let launches = session
        .state
        .lock()
        .await
        .hermes_delegations
        .values()
        .cloned()
        .collect::<Vec<_>>();
    if launches.is_empty() {
        return Ok(());
    }

    let configuration = super::launch::launch_configuration(&request.profile)?;
    let hermes_home = configuration
        .environment
        .get("HERMES_HOME")
        .map(|path| profile_path(path, &configuration.home))
        .unwrap_or_else(|| configuration.home.join(".hermes"));
    let store = hermes_home.join("state.db");
    let mut pending = launches
        .iter()
        .map(|launch| launch.delegation_id.clone())
        .collect::<HashSet<_>>();
    let started_at = Instant::now();

    loop {
        if sink.is_closed() {
            return Ok(());
        }
        let ids = pending.iter().cloned().collect::<Vec<_>>();
        let snapshots = read_hermes_delegation_snapshots(&store, ids).await?;
        for launch in &launches {
            if !pending.contains(&launch.delegation_id) {
                continue;
            }
            let Some(snapshot) = snapshots.get(&launch.delegation_id) else {
                continue;
            };
            if !hermes_delegation_is_terminal(&snapshot.state) {
                continue;
            }
            emit_hermes_delegation_result(session, sink, session_id, launch, snapshot).await?;
            pending.remove(&launch.delegation_id);
        }

        if pending.is_empty() {
            session.state.lock().await.hermes_delegations.clear();
            return Ok(());
        }
        if started_at.elapsed() >= ACP_REQUEST_TIMEOUT {
            let message = "Hermes subagent monitoring timed out before the delegation ledger reached a terminal state.";
            fail_hermes_delegations(session, sink, session_id, &launches, &pending, message).await;
            return Err(message.into());
        }
        if snapshots.is_empty() && started_at.elapsed() >= HERMES_DELEGATION_APPEAR_TIMEOUT {
            let message =
                "Hermes dispatched subagent work but did not publish it to the delegation ledger.";
            fail_hermes_delegations(session, sink, session_id, &launches, &pending, message).await;
            return Err(message.into());
        }
        tokio::time::sleep(HERMES_DELEGATION_POLL_INTERVAL).await;
    }
}

fn hermes_delegation_is_terminal(state: &str) -> bool {
    matches!(
        state.to_ascii_lowercase().as_str(),
        "completed" | "failed" | "error" | "cancelled" | "canceled" | "timeout" | "timed_out"
    )
}

async fn read_hermes_delegation_snapshots(
    path: &std::path::Path,
    delegation_ids: Vec<String>,
) -> Result<HashMap<String, HermesDelegationSnapshot>, String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        use rusqlite::{Connection, OpenFlags, OptionalExtension};

        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| {
            format!(
                "Could not open the Hermes delegation ledger {}: {error}",
                path.display()
            )
        })?;
        let mut snapshots = HashMap::new();
        for delegation_id in delegation_ids {
            let row = connection
                .query_row(
                    "SELECT state, result_json FROM async_delegations WHERE delegation_id = ?1",
                    [&delegation_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .optional()
                .map_err(|error| {
                    format!("Could not read Hermes delegation {delegation_id}: {error}")
                })?;
            let Some((state, result)) = row else {
                continue;
            };
            let result = result
                .map(|result| {
                    serde_json::from_str(&result).map_err(|error| {
                        format!("Hermes delegation {delegation_id} stored invalid JSON: {error}")
                    })
                })
                .transpose()?;
            snapshots.insert(delegation_id, HermesDelegationSnapshot { state, result });
        }
        Ok(snapshots)
    })
    .await
    .map_err(|error| format!("Hermes delegation reader stopped unexpectedly: {error}"))?
}

async fn emit_hermes_delegation_result(
    session: &Arc<AcpSession>,
    sink: &DraftSender,
    session_id: &str,
    launch: &HermesDelegationLaunch,
    snapshot: &HermesDelegationSnapshot,
) -> Result<(), String> {
    let results = snapshot
        .result
        .as_ref()
        .and_then(|result| result.get("results"))
        .and_then(Value::as_array);
    for (index, task) in launch.tasks.iter().enumerate() {
        let result = results.and_then(|results| {
            results
                .iter()
                .find(|result| {
                    result.get("task_index").and_then(Value::as_u64) == Some(index as u64)
                })
                .or_else(|| results.get(index))
        });
        let native_status = result
            .and_then(|result| result.get("status"))
            .and_then(Value::as_str)
            .unwrap_or(&snapshot.state);
        let status = match native_status.to_ascii_lowercase().as_str() {
            "completed" => "completed",
            "cancelled" | "canceled" => "cancelled",
            _ => "failed",
        };
        let output = result
            .and_then(|result| result.get("summary").or_else(|| result.get("error")))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                snapshot
                    .result
                    .as_ref()
                    .and_then(|result| result.get("error"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        let model = result
            .and_then(|result| result.get("model"))
            .and_then(Value::as_str);
        let line = serde_json::to_vec(&json!({
            "method": "_hermes/delegation",
            "params": {
                "sessionId": session_id,
                "agentId": task.agent_id,
                "delegationId": launch.delegation_id,
                "status": status,
                "goal": task.goal,
                "model": model,
                "output": output
            }
        }))
        .map_err(|error| error.to_string())?;
        let drafts = {
            let mut state = session.state.lock().await;
            normalize(&line, ChatProvider::Hermes, &mut state.normalizer)
                .map_err(|error| error.to_string())?
        };
        for draft in drafts {
            yield_draft(sink, draft).await;
        }
    }
    Ok(())
}

async fn fail_hermes_delegations(
    session: &Arc<AcpSession>,
    sink: &DraftSender,
    session_id: &str,
    launches: &[HermesDelegationLaunch],
    pending: &HashSet<String>,
    message: &str,
) {
    for launch in launches
        .iter()
        .filter(|launch| pending.contains(&launch.delegation_id))
    {
        let snapshot = HermesDelegationSnapshot {
            state: "failed".into(),
            result: Some(json!({"error": message})),
        };
        let _ = emit_hermes_delegation_result(session, sink, session_id, launch, &snapshot).await;
    }
}

async fn monitor_openclaw_tasks(
    session: &Arc<AcpSession>,
    request: &TurnRequest,
    session_id: &str,
    sink: &DraftSender,
) -> Result<(), String> {
    let root_run_ids: HashSet<String> = session
        .state
        .lock()
        .await
        .normalizer
        .active_agent_ids()
        .into_iter()
        .collect();
    if root_run_ids.is_empty() {
        return Ok(());
    }

    let configuration = super::launch::launch_configuration(&request.profile)?;
    let started_at = Instant::now();
    let mut last_snapshot_by_task = HashMap::<String, String>::new();
    let mut consecutive_failures = 0usize;

    loop {
        if sink.is_closed() {
            return Ok(());
        }

        match openclaw_task_snapshot(&configuration, &request.working_directory).await {
            Ok(tasks) => {
                consecutive_failures = 0;
                let relevant = relevant_openclaw_tasks(&tasks, &root_run_ids);
                let found_roots: HashSet<&str> = relevant
                    .iter()
                    .filter_map(|task| task.get("runId").and_then(Value::as_str))
                    .filter(|run_id| root_run_ids.contains(*run_id))
                    .collect();

                for task in &relevant {
                    let Some(task_id) = task.get("taskId").and_then(Value::as_str) else {
                        continue;
                    };
                    let snapshot = serde_json::to_string(task).unwrap_or_default();
                    if last_snapshot_by_task.get(task_id) == Some(&snapshot) {
                        continue;
                    }
                    last_snapshot_by_task.insert(task_id.to_string(), snapshot);
                    let line = serde_json::to_vec(&json!({
                        "method": "_openclaw/task",
                        "params": {"sessionId": session_id, "task": task}
                    }))
                    .map_err(|error| error.to_string())?;
                    let drafts = {
                        let mut state = session.state.lock().await;
                        normalize(&line, ChatProvider::Openclaw, &mut state.normalizer)
                            .map_err(|error| error.to_string())?
                    };
                    for draft in drafts {
                        yield_draft(sink, draft).await;
                    }
                }

                if found_roots.len() == root_run_ids.len()
                    && relevant.iter().all(openclaw_task_is_terminal)
                {
                    return Ok(());
                }
                if found_roots.is_empty() && started_at.elapsed() >= OPENCLAW_TASK_APPEAR_TIMEOUT {
                    let message = "OpenClaw accepted the subagent run but did not publish it to the Gateway task ledger.";
                    fail_openclaw_runs(session, sink, session_id, &root_run_ids, message).await;
                    return Err(message.into());
                }
            }
            Err(error) => {
                consecutive_failures += 1;
                if consecutive_failures >= 5 {
                    let message = format!(
                        "OpenClaw subagent monitoring stopped after repeated Gateway errors: {error}"
                    );
                    fail_openclaw_runs(session, sink, session_id, &root_run_ids, &message).await;
                    return Err(message);
                }
            }
        }

        tokio::time::sleep(OPENCLAW_TASK_POLL_INTERVAL).await;
    }
}

async fn openclaw_task_snapshot(
    configuration: &super::launch::LaunchConfiguration,
    working_directory: &str,
) -> Result<Vec<Value>, String> {
    let params = json!({"limit": 500}).to_string();
    let mut command = tokio::process::Command::new(&configuration.executable);
    command
        .args([
            "gateway",
            "call",
            "tasks.list",
            "--json",
            "--timeout",
            "5000",
            "--params",
            params.as_str(),
        ])
        .envs(&configuration.environment)
        .env("OPENCLAW_HIDE_BANNER", "1")
        .env("OPENCLAW_SUPPRESS_NOTES", "1")
        .current_dir(working_directory)
        .kill_on_drop(true);
    let output = tokio::time::timeout(OPENCLAW_TASK_QUERY_TIMEOUT, command.output())
        .await
        .map_err(|_| "Gateway tasks.list timed out".to_string())?
        .map_err(|error| format!("Could not query Gateway tasks.list: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "Gateway tasks.list exited {}",
            output.status.code().unwrap_or(-1)
        ));
    }
    let response: Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Gateway tasks.list returned invalid JSON: {error}"))?;
    if response.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(response
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("Gateway rejected tasks.list")
            .to_string());
    }
    response
        .get("tasks")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "Gateway tasks.list omitted its task array".to_string())
}

fn relevant_openclaw_tasks(tasks: &[Value], root_run_ids: &HashSet<String>) -> Vec<Value> {
    let mut relevant_task_ids: HashSet<String> = tasks
        .iter()
        .filter(|task| {
            task.get("runId")
                .and_then(Value::as_str)
                .is_some_and(|run_id| root_run_ids.contains(run_id))
        })
        .filter_map(|task| task.get("taskId").and_then(Value::as_str).map(String::from))
        .collect();

    loop {
        let discovered: Vec<String> = tasks
            .iter()
            .filter(|task| {
                task.get("parentTaskId")
                    .and_then(Value::as_str)
                    .is_some_and(|parent_id| relevant_task_ids.contains(parent_id))
            })
            .filter_map(|task| task.get("taskId").and_then(Value::as_str).map(String::from))
            .filter(|task_id| !relevant_task_ids.contains(task_id))
            .collect();
        if discovered.is_empty() {
            break;
        }
        relevant_task_ids.extend(discovered);
    }

    let run_id_by_task: HashMap<&str, &str> = tasks
        .iter()
        .filter_map(|task| Some((task.get("taskId")?.as_str()?, task.get("runId")?.as_str()?)))
        .collect();
    let mut relevant: Vec<Value> = tasks
        .iter()
        .filter(|task| {
            task.get("taskId")
                .and_then(Value::as_str)
                .is_some_and(|task_id| relevant_task_ids.contains(task_id))
                && openclaw_task_is_subagent(task)
        })
        .cloned()
        .map(|mut task| {
            let parent_run_id = task
                .get("parentTaskId")
                .and_then(Value::as_str)
                .and_then(|task_id| run_id_by_task.get(task_id))
                .copied();
            if let (Some(parent_run_id), Some(object)) = (parent_run_id, task.as_object_mut()) {
                object.insert("parentRunId".into(), Value::String(parent_run_id.into()));
            }
            task
        })
        .collect();
    relevant.sort_by(|left, right| {
        left.get("createdAt")
            .and_then(Value::as_i64)
            .cmp(&right.get("createdAt").and_then(Value::as_i64))
            .then_with(|| {
                left.get("taskId")
                    .and_then(Value::as_str)
                    .cmp(&right.get("taskId").and_then(Value::as_str))
            })
    });
    relevant
}

fn openclaw_task_is_subagent(task: &Value) -> bool {
    task.get("kind").and_then(Value::as_str) == Some("subagent")
        || task.get("runtime").and_then(Value::as_str) == Some("subagent")
}

fn openclaw_task_is_terminal(task: &Value) -> bool {
    matches!(
        task.get("status").and_then(Value::as_str),
        Some("completed" | "failed" | "timed_out" | "cancelled")
    )
}

async fn fail_openclaw_runs(
    session: &Arc<AcpSession>,
    sink: &DraftSender,
    session_id: &str,
    run_ids: &HashSet<String>,
    message: &str,
) {
    for run_id in run_ids {
        let line = serde_json::to_vec(&json!({
            "method": "_openclaw/task",
            "params": {"sessionId": session_id, "task": {
                "runId": run_id, "status": "failed", "error": message
            }}
        }))
        .unwrap_or_default();
        let drafts = {
            let mut state = session.state.lock().await;
            normalize(&line, ChatProvider::Openclaw, &mut state.normalizer).unwrap_or_default()
        };
        for draft in drafts {
            yield_draft(sink, draft).await;
        }
    }
}

async fn ensure_openclaw_model(
    session: &Arc<AcpSession>,
    request: &TurnRequest,
    session_id: &str,
    created_new_session: bool,
) -> Result<(), String> {
    let (desired_state, params) = openclaw_model_patch(session_id, &request.model)?;
    let current_model = session.state.lock().await.current_model.clone();
    if current_model.as_deref() == Some(desired_state.as_str()) {
        return Ok(());
    }

    // A brand-new Gateway session already inherits its configured default.
    // Loaded sessions and explicit model choices are patched so the persisted
    // Maxx selection remains authoritative without mutating global config.
    if created_new_session && desired_state == "Default" {
        session.state.lock().await.current_model = Some(desired_state);
        return Ok(());
    }

    let configuration = super::launch::launch_configuration(&request.profile)?;
    let params = serde_json::to_string(&params)
        .map_err(|error| format!("Could not encode OpenClaw model selection: {error}"))?;
    let mut command = tokio::process::Command::new(&configuration.executable);
    command
        .args([
            "gateway",
            "call",
            "sessions.patch",
            "--json",
            "--params",
            params.as_str(),
        ])
        .envs(configuration.environment)
        .env("OPENCLAW_HIDE_BANNER", "1")
        .env("OPENCLAW_SUPPRESS_NOTES", "1")
        .current_dir(&request.working_directory)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| "OpenClaw session model selection timed out".to_string())?
        .map_err(|error| format!("Could not apply the OpenClaw session model: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "OpenClaw session model selection exited {}",
            output.status.code().unwrap_or(-1)
        ));
    }
    let response: Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("OpenClaw returned invalid model-selection JSON: {error}"))?;
    if response.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = response
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("Gateway rejected the session model");
        return Err(format!(
            "OpenClaw could not select {desired_state}: {message}"
        ));
    }
    session.state.lock().await.current_model = Some(desired_state);
    Ok(())
}

fn configure_acp_environment(
    provider: ChatProvider,
    host_tools: &[Arc<HostToolAccess>],
    environment: &mut HashMap<String, String>,
) {
    if provider != ChatProvider::Hermes {
        return;
    }
    if !host_tools.is_empty() {
        environment.insert("HERMES_ACP_SKIP_CONFIGURED_MCP".into(), "1".into());
    }
    let mut policies = Vec::new();
    if host_tools.iter().any(|tool| tool.name == "maxx_browser") {
        environment.insert(
            "HERMES_ACP_DISABLED_TOOLSETS".into(),
            "browser,computer_use".into(),
        );
        policies.push(HERMES_MAXX_BROWSER_POLICY);
    }
    if let Some(policy) = crate::host_tools::computer_policy(host_tools) {
        policies.push(policy);
    }
    if host_tools
        .iter()
        .any(|tool| tool.name == "maxx_automations")
    {
        policies.push(HERMES_MAXX_AUTOMATION_POLICY);
    }
    if let Some(policy) = crate::host_tools::agent_coordination_policy(host_tools) {
        policies.push(policy);
    }
    if !policies.is_empty() {
        environment.insert(
            "HERMES_ACP_EPHEMERAL_SYSTEM_PROMPT".into(),
            policies.join("\n\n"),
        );
    }
}

fn acp_mcp_servers(host_tools: &[Arc<HostToolAccess>], supports_http_mcp: bool) -> Vec<Value> {
    if supports_http_mcp {
        return host_tools
            .iter()
            .map(|access| {
                json!({
                    "type": "http",
                    "name": access.name,
                    "url": access.endpoint,
                    "headers": [{
                        "name": "Authorization",
                        "value": format!("Bearer {}", access.bearer_token)
                    }]
                })
            })
            .collect();
    }
    let executable = match std::env::current_exe() {
        Ok(executable) => executable,
        Err(error) => {
            log::error!("could not resolve Maxx MCP stdio bridge: {error}");
            return Vec::new();
        }
    };
    host_tools
        .iter()
        .map(|access| {
            let (bridge_argument, endpoint_env, token_env) = if access.name == "maxx_browser" {
                (
                    crate::browser_runtime::BRIDGE_ARGUMENT,
                    crate::browser_runtime::ENDPOINT_ENV,
                    crate::browser_runtime::TOKEN_ENV,
                )
            } else {
                (
                    crate::browser_runtime::HOST_TOOL_BRIDGE_ARGUMENT,
                    crate::browser_runtime::HOST_TOOL_ENDPOINT_ENV,
                    crate::browser_runtime::HOST_TOOL_TOKEN_ENV,
                )
            };
            json!({
                "name": access.name,
                "command": executable,
                "args": [bridge_argument],
                "env": [
                    {"name": endpoint_env, "value": access.endpoint},
                    {"name": token_env, "value": access.bearer_token}
                ]
            })
        })
        .collect()
}

fn acp_session_mcp_servers(
    provider: ChatProvider,
    host_tools: &[Arc<HostToolAccess>],
    supports_http_mcp: bool,
) -> Vec<Value> {
    if provider == ChatProvider::Openclaw {
        // OpenClaw's Gateway bridge rejects non-empty per-session MCP lists.
        // Its tools are configured at the Gateway or agent layer instead.
        Vec::new()
    } else {
        acp_mcp_servers(host_tools, supports_http_mcp)
    }
}

fn acp_current_model(response: &Value) -> Option<String> {
    response
        .get("models")
        .and_then(Value::as_object)
        .and_then(|models| models.get("currentModelId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn acp_config_current(response: &Value, config_id: &str) -> Option<String> {
    response
        .get("configOptions")
        .and_then(Value::as_array)
        .and_then(|options| {
            options
                .iter()
                .find(|option| option.get("id").and_then(Value::as_str) == Some(config_id))
        })
        .and_then(|option| option.get("currentValue"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn spawn_reader(session: Arc<AcpSession>, process: Arc<JsonLineProcess>) {
    tokio::spawn(async move {
        loop {
            let line = {
                let mut lines = process.lines.lock().await;
                lines.recv().await
            };
            let closed = match line {
                Some(Ok(line)) => {
                    receive(&session, &line).await;
                    false
                }
                _ => true,
            };
            if closed {
                let (sink, pending) = {
                    let mut state = session.state.lock().await;
                    let Some(current) = &state.process else {
                        return;
                    };
                    if !Arc::ptr_eq(current, &process) {
                        return;
                    }
                    state.process = None;
                    state.session_id = None;
                    state.current_model = None;
                    state.current_effort = None;
                    state.default_effort = None;
                    state.hermes_delegations.clear();
                    state.normalizer = NormalizerState::default();
                    state.supports_load_session = false;
                    state.supports_http_mcp = false;
                    let pending: Vec<_> = state.pending.drain().collect();
                    (state.current_turn.take().map(|(_, s)| s), pending)
                };
                for (_, sender) in pending {
                    let _ = sender.send(Err(format!(
                        "{} connection closed",
                        session.provider.display_name()
                    )));
                }
                if let Some(sink) = sink {
                    yield_error(
                        &sink,
                        format!("{} connection closed", session.provider.display_name()),
                    )
                    .await;
                }
                return;
            }
        }
    });
}

async fn receive(session: &Arc<AcpSession>, line: &[u8]) {
    let Ok(value) = serde_json::from_slice::<Value>(line) else {
        return;
    };
    let Some(object) = value.as_object() else {
        return;
    };
    session
        .activity
        .send_modify(|version| *version = version.wrapping_add(1));

    // Responses to our requests resolve in-loop, preserving delivery order.
    let is_response = !object.contains_key("method")
        && (object.contains_key("result") || object.contains_key("error"));
    if is_response {
        if let Some(id) = object.get("id") {
            let key = match id {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            let sender = session.state.lock().await.pending.remove(&key);
            if let Some(sender) = sender {
                let result = if let Some(error) = object.get("error") {
                    Err(error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("ACP error")
                        .to_string())
                } else {
                    Ok(object.get("result").cloned().unwrap_or(Value::Null))
                };
                let _ = sender.send(result);
                return;
            }
        }
    }

    let method = object
        .get("method")
        .and_then(Value::as_str)
        .map(String::from);
    let mut state = session.state.lock().await;

    // Port of the Swift `turnBySession` guard: only lines for the bound
    // session reach the live turn. `session/load` replays the entire prior
    // conversation as `session/update` notifications before its response —
    // the session is not bound yet at that point, so the replay is dropped
    // instead of streaming history into the new turn. Unknown server→client
    // requests still get a -32601 answer so the agent is not left waiting.
    let line_session = object
        .get("params")
        .and_then(Value::as_object)
        .and_then(|p| p.get("sessionId"))
        .and_then(Value::as_str);
    let session_bound = match (state.session_id.as_deref(), line_session) {
        (Some(bound), Some(session)) => bound == session,
        (Some(_), None) => true,
        (None, _) => false,
    };
    if !session_bound {
        if let (Some(native_id), Some(method)) = (object.get("id"), &method) {
            let process = state.process.clone();
            let native_id = native_id.clone();
            let method = method.clone();
            drop(state);
            if let Some(process) = process {
                let _ = process
                    .send(&json!({
                        "jsonrpc": "2.0",
                        "id": native_id,
                        "error": {"code": -32601, "message": format!("Maxx does not support ACP client method {method}.")}
                    }))
                    .await;
            }
        }
        return;
    }

    let mut hermes_launch = (session.provider == ChatProvider::Hermes)
        .then(|| hermes_delegation_launch(&value))
        .flatten();

    let drafts = match normalize(line, session.provider, &mut state.normalizer) {
        Ok(drafts) => drafts,
        Err(error) => {
            let current = state.current_turn.take();
            drop(state);
            if let Some((_, sink)) = current {
                yield_error(&sink, error.to_string()).await;
            }
            return;
        }
    };
    if session.provider == ChatProvider::Hermes {
        if hermes_launch.is_none() {
            hermes_launch = hermes_delegation_launch_from_drafts(&drafts);
        }
        if let Some(launch) = hermes_launch {
            state
                .hermes_delegations
                .insert(launch.delegation_id.clone(), launch);
        }
    }

    // Server → client request: remember the native id for resolve(); answer
    // unsupported methods with -32601 like the Swift runtime.
    if let (Some(native_id), Some(method)) = (object.get("id"), &method) {
        let interactive: Vec<Uuid> = drafts
            .iter()
            .filter_map(|d| match d {
                ProviderEventDraft::Payload {
                    request_id: Some(id),
                    ..
                } => Some(*id),
                _ => None,
            })
            .collect();
        if interactive.is_empty() {
            if method != "session/update" {
                let process = state.process.clone();
                let native_id = native_id.clone();
                let method = method.clone();
                drop(state);
                if let Some(process) = process {
                    let _ = process
                        .send(&json!({
                            "jsonrpc": "2.0",
                            "id": native_id,
                            "error": {"code": -32601, "message": format!("Maxx does not support ACP client method {method}.")}
                        }))
                        .await;
                }
                state = session.state.lock().await;
            }
        } else {
            let option_by_decision = option_map(object);
            let is_question =
                method == "session/request_input" || method == "session/request_user_input";
            for request_id in interactive {
                state.interactions.insert(
                    request_id,
                    PendingInteraction {
                        native_id: native_id.clone(),
                        option_by_decision: option_by_decision.clone(),
                        is_question,
                    },
                );
            }
        }
    }

    let sink = state.current_turn.as_ref().map(|(_, sink)| sink.clone());
    drop(state);
    let Some(sink) = sink else { return };
    for draft in drafts {
        yield_draft(&sink, draft).await;
    }
}

fn option_map(object: &serde_json::Map<String, Value>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let options = object
        .get("params")
        .and_then(Value::as_object)
        .and_then(|p| p.get("options"))
        .and_then(Value::as_array);
    if let Some(options) = options {
        for option in options.iter().filter_map(Value::as_object) {
            let Some(id) = option.get("optionId").and_then(Value::as_str) else {
                continue;
            };
            let kind = option
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let key = if kind.contains("reject") {
                "deny"
            } else if kind.contains("always") {
                "approveForSession"
            } else {
                "approve"
            };
            map.entry(key.to_string()).or_insert_with(|| id.to_string());
        }
    }
    map
}

async fn rpc_request(
    session: &Arc<AcpSession>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let id = session.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    let activity = session.activity.subscribe();
    let process = {
        let mut state = session.state.lock().await;
        let process = state
            .process
            .clone()
            .ok_or_else(|| format!("{} connection closed", session.provider.display_name()))?;
        state.pending.insert(id.to_string(), tx);
        process
    };
    process
        .send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
        .await?;
    let timeout_policy = if method == "session/prompt" {
        RpcTimeoutPolicy::Inactivity
    } else {
        RpcTimeoutPolicy::Absolute
    };
    match wait_for_rpc_response(rx, activity, ACP_REQUEST_TIMEOUT, timeout_policy).await {
        RpcWaitOutcome::Response(result) => result,
        RpcWaitOutcome::Dropped => Err("ACP request dropped".into()),
        RpcWaitOutcome::TimedOut => {
            reset_timed_out_session(session, &id.to_string(), method).await;
            if timeout_policy == RpcTimeoutPolicy::Inactivity {
                Err(format!(
                    "{} became unresponsive: no ACP activity for 10 minutes",
                    session.provider.display_name()
                ))
            } else {
                Err(format!("ACP {method} request timed out"))
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RpcTimeoutPolicy {
    Absolute,
    Inactivity,
}

enum RpcWaitOutcome {
    Response(Result<Value, String>),
    Dropped,
    TimedOut,
}

async fn wait_for_rpc_response(
    mut response: oneshot::Receiver<Result<Value, String>>,
    mut activity: watch::Receiver<u64>,
    timeout: Duration,
    policy: RpcTimeoutPolicy,
) -> RpcWaitOutcome {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    let mut activity_open = true;

    loop {
        tokio::select! {
            result = &mut response => {
                return match result {
                    Ok(result) => RpcWaitOutcome::Response(result),
                    Err(_) => RpcWaitOutcome::Dropped,
                };
            }
            changed = activity.changed(), if policy == RpcTimeoutPolicy::Inactivity && activity_open => {
                if changed.is_ok() {
                    deadline.as_mut().reset(Instant::now() + timeout);
                } else {
                    activity_open = false;
                }
            }
            _ = &mut deadline => return RpcWaitOutcome::TimedOut,
        }
    }
}

async fn reset_timed_out_session(session: &Arc<AcpSession>, request_id: &str, method: &str) {
    let (process, session_id, pending) = {
        let mut state = session.state.lock().await;
        state.pending.remove(request_id);
        let pending: Vec<_> = state.pending.drain().map(|(_, sender)| sender).collect();
        let process = state.process.take();
        let session_id = state.session_id.take();
        state.interactions.clear();
        state.current_model = None;
        state.current_effort = None;
        state.default_effort = None;
        state.hermes_delegations.clear();
        state.normalizer = NormalizerState::default();
        state.supports_load_session = false;
        state.supports_http_mcp = false;
        (process, session_id, pending)
    };

    for sender in pending {
        let _ = sender.send(Err(format!("ACP session reset after {method} timed out")));
    }

    if let Some(process) = process {
        if let Some(session_id) = session_id {
            let _ = process
                .send(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": {"sessionId": session_id}
                }))
                .await;
        }
        process.shutdown().await;
    }
}

async fn force_cancel(session: &Arc<AcpSession>, turn_id: Uuid) {
    let sink = {
        let mut state = session.state.lock().await;
        if state.current_turn.as_ref().map(|(id, _)| *id) != Some(turn_id) {
            return;
        }
        state.current_turn.take().map(|(_, sink)| sink)
    };
    if let Some(sink) = sink {
        yield_draft(
            &sink,
            ProviderEventDraft::Terminal(ProviderTurnTerminalState::Cancelled),
        )
        .await;
    }
}

#[cfg(test)]
mod browser_mcp_tests {
    use super::*;
    use crate::browser_runtime::BrowserProviderAccess;

    fn test_session() -> Arc<AcpSession> {
        let (activity, _) = watch::channel(0);
        Arc::new(AcpSession {
            provider: ChatProvider::Hermes,
            state: Mutex::new(SessionState::default()),
            next_id: AtomicI64::new(1),
            activity,
        })
    }

    #[test]
    fn persistent_acp_harnesses_have_exact_cleanup_commands() {
        assert_eq!(
            acp_cleanup_arguments(ChatProvider::Grok, "session-id").unwrap(),
            ["sessions", "delete", "session-id"]
        );
        assert_eq!(
            acp_cleanup_arguments(ChatProvider::Hermes, "session-id").unwrap(),
            ["sessions", "delete", "--yes", "session-id"]
        );
        assert!(acp_cleanup_arguments(ChatProvider::Cursor, "session-id").is_none());
        assert!(acp_cleanup_arguments(ChatProvider::Openclaw, "session-id").is_none());
        assert!(acp_cleanup_arguments(ChatProvider::Omp, "session-id").is_none());
    }

    #[test]
    fn omp_launch_scopes_auto_approval_to_autonomous_turns() {
        let mut request = crate::engine::test_request(ChatProvider::Omp);
        request.agent_instructions = Some("You are Dana.".into());
        request.ephemeral = true;

        assert_eq!(
            omp_arguments(&request).unwrap(),
            [
                "--append-system-prompt",
                "You are Dana.",
                "--no-session",
                "acp"
            ]
        );

        request.auto_approve_tools = true;
        assert_eq!(
            omp_arguments(&request).unwrap(),
            [
                "--append-system-prompt",
                "You are Dana.",
                "--no-session",
                "--auto-approve",
                "acp"
            ]
        );
    }

    #[test]
    fn cursor_launch_selects_the_cli_model_before_starting_acp() {
        let mut request = crate::engine::test_request(ChatProvider::Cursor);
        request.model = "gpt-5.6-sol-high".into();

        assert_eq!(
            cursor_arguments(&request).unwrap(),
            ["--model", "gpt-5.6-sol-high", "acp"]
        );

        request.model = "default".into();
        assert_eq!(
            cursor_arguments(&request).unwrap(),
            ["--model", "auto", "acp"]
        );
    }

    #[test]
    fn reads_omp_acp_config_values() {
        let response = json!({
            "sessionId": "session-id",
            "configOptions": [
                {"id": "model", "currentValue": "sparky/qwen"},
                {"id": "thinking", "currentValue": "off"}
            ]
        });
        assert_eq!(
            acp_config_current(&response, "model").as_deref(),
            Some("sparky/qwen")
        );
        assert_eq!(
            acp_config_current(&response, "thinking").as_deref(),
            Some("off")
        );
    }

    #[tokio::test]
    async fn cursor_cleanup_removes_only_the_ephemeral_session_directory() {
        let session_id = Uuid::new_v4().to_string();
        let root = std::env::temp_dir().join(format!("maxx-cursor-cleanup-{}", Uuid::new_v4()));
        let transcripts = root.join("project").join("agent-transcripts");
        let session = transcripts.join(&session_id);
        let sibling = transcripts.join("keep-me");
        std::fs::create_dir_all(&session).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(session.join(format!("{session_id}.jsonl")), "{}").unwrap();

        discard_cursor_session(&root, &session_id).await.unwrap();

        assert!(!session.exists());
        assert!(sibling.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn hermes_dispatch_maps_each_goal_to_a_stable_agent_id() {
        let launch = hermes_delegation_launch(&json!({
            "params": {"update": {
                "toolCallId": "tool-1",
                "rawOutput": serde_json::to_string(&json!({
                    "status": "dispatched",
                    "delegation_id": "deleg-1",
                    "goals": ["First", "Second"]
                })).unwrap()
            }}
        }))
        .unwrap();

        assert_eq!(launch.delegation_id, "deleg-1");
        assert_eq!(launch.tasks[0].agent_id, "tool-1");
        assert_eq!(launch.tasks[1].agent_id, "tool-1:1");
        assert_eq!(launch.tasks[1].goal, "Second");
    }

    #[tokio::test]
    async fn reads_hermes_durable_delegation_results() {
        let root = std::env::temp_dir().join(format!("maxx-hermes-ledger-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("state.db");
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE async_delegations (
                    delegation_id TEXT PRIMARY KEY,
                    state TEXT NOT NULL,
                    result_json TEXT
                );",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO async_delegations (delegation_id, state, result_json)
                 VALUES (?1, ?2, ?3)",
                rusqlite::params![
                    "deleg-1",
                    "completed",
                    json!({"results": [{"task_index": 0, "status": "completed", "summary": "OK"}]})
                        .to_string()
                ],
            )
            .unwrap();
        drop(connection);

        let snapshots = read_hermes_delegation_snapshots(&path, vec!["deleg-1".into()])
            .await
            .unwrap();
        assert_eq!(snapshots["deleg-1"].state, "completed");
        assert_eq!(
            snapshots["deleg-1"]
                .result
                .as_ref()
                .and_then(|result| result.pointer("/results/0/summary"))
                .and_then(Value::as_str),
            Some("OK")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn hermes_with_maxx_browser_gets_an_exclusive_browser_surface() {
        let mut environment = HashMap::from([("PATH".into(), "/bin".into())]);

        let browser = Arc::new(HostToolAccess::new(
            "maxx_browser",
            "http://127.0.0.1:43123/mcp",
            "secret-token",
        ));
        configure_acp_environment(ChatProvider::Hermes, &[browser], &mut environment);

        assert_eq!(
            environment
                .get("HERMES_ACP_DISABLED_TOOLSETS")
                .map(String::as_str),
            Some("browser,computer_use")
        );
        assert_eq!(
            environment
                .get("HERMES_ACP_SKIP_CONFIGURED_MCP")
                .map(String::as_str),
            Some("1")
        );
        assert!(environment["HERMES_ACP_EPHEMERAL_SYSTEM_PROMPT"]
            .contains("only browser-control surface"));
        assert_eq!(environment.get("PATH").map(String::as_str), Some("/bin"));
    }

    #[test]
    fn hermes_with_browser_and_automations_gets_both_host_tool_policies() {
        let mut environment = HashMap::new();
        let tools = vec![
            Arc::new(HostToolAccess::new(
                "maxx_browser",
                "http://127.0.0.1:43123/mcp",
                "browser-secret",
            )),
            Arc::new(HostToolAccess::new(
                "maxx_automations",
                "http://127.0.0.1:43124/mcp",
                "automation-secret",
            )),
        ];

        configure_acp_environment(ChatProvider::Hermes, &tools, &mut environment);

        let policy = &environment["HERMES_ACP_EPHEMERAL_SYSTEM_PROMPT"];
        assert!(policy.contains("only browser-control surface"));
        assert!(policy.contains("mcp__maxx_automations__schedule"));
        assert!(policy.contains("remind me"));
        assert!(policy.contains("Never substitute terminal sleep"));
    }

    #[test]
    fn other_acp_sessions_keep_their_native_tool_surface() {
        let mut environment = HashMap::new();
        configure_acp_environment(ChatProvider::Hermes, &[], &mut environment);
        let browser = Arc::new(HostToolAccess::new(
            "maxx_browser",
            "http://127.0.0.1:43123/mcp",
            "secret-token",
        ));
        configure_acp_environment(ChatProvider::Grok, &[browser], &mut environment);
        assert!(environment.is_empty());
    }

    #[test]
    fn hermes_automation_overlay_keeps_browser_toolsets_and_advertises_scheduler() {
        let mut environment = HashMap::new();
        let automation = Arc::new(HostToolAccess::new(
            "maxx_automations",
            "http://127.0.0.1:43124/mcp",
            "automation-secret",
        ));
        configure_acp_environment(ChatProvider::Hermes, &[automation], &mut environment);
        assert_eq!(
            environment
                .get("HERMES_ACP_SKIP_CONFIGURED_MCP")
                .map(String::as_str),
            Some("1")
        );
        assert!(!environment.contains_key("HERMES_ACP_DISABLED_TOOLSETS"));
        assert!(environment["HERMES_ACP_EPHEMERAL_SYSTEM_PROMPT"]
            .contains("mcp__maxx_automations__schedule"));
    }

    #[test]
    fn emits_http_when_advertised_and_stdio_otherwise() {
        let access = BrowserProviderAccess {
            session_id: Uuid::new_v4(),
            endpoint: "http://127.0.0.1:43123/mcp".into(),
            bearer_token: "secret-token".into(),
        };
        let host_tool = Arc::new(access.as_host_tool());
        let stdio = acp_mcp_servers(&[host_tool.clone()], false);
        assert_eq!(stdio.len(), 1);
        assert_eq!(stdio[0]["name"], "maxx_browser");
        assert_eq!(
            stdio[0]["args"],
            json!([crate::browser_runtime::BRIDGE_ARGUMENT])
        );
        assert_eq!(
            stdio[0]["env"],
            json!([
                {"name": crate::browser_runtime::ENDPOINT_ENV, "value": "http://127.0.0.1:43123/mcp"},
                {"name": crate::browser_runtime::TOKEN_ENV, "value": "secret-token"}
            ])
        );
        assert!(!stdio[0]["command"].as_str().unwrap().is_empty());
        assert!(acp_mcp_servers(&[], true).is_empty());

        assert_eq!(
            acp_mcp_servers(&[host_tool], true),
            vec![json!({
                "type": "http",
                "name": "maxx_browser",
                "url": "http://127.0.0.1:43123/mcp",
                "headers": [{
                    "name": "Authorization",
                    "value": "Bearer secret-token"
                }]
            })]
        );
    }

    #[test]
    fn emits_all_scoped_host_tools_for_http_acp() {
        let tools = vec![
            Arc::new(HostToolAccess::new(
                "maxx_browser",
                "http://127.0.0.1:43123/mcp",
                "browser-secret",
            )),
            Arc::new(HostToolAccess::new(
                "maxx_automations",
                "http://127.0.0.1:43124/mcp",
                "automation-secret",
            )),
        ];
        let servers = acp_mcp_servers(&tools, true);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[1]["name"], "maxx_automations");
        assert_eq!(
            servers[1]["headers"][0]["value"],
            "Bearer automation-secret"
        );
    }

    #[test]
    fn openclaw_uses_only_gateway_configured_tools() {
        let tools = vec![Arc::new(HostToolAccess::new(
            "maxx_browser",
            "http://127.0.0.1:43123/mcp",
            "browser-secret",
        ))];

        assert!(acp_session_mcp_servers(ChatProvider::Openclaw, &tools, false).is_empty());
        assert_eq!(
            acp_session_mcp_servers(ChatProvider::Grok, &tools, false).len(),
            1
        );
    }

    #[test]
    fn openclaw_model_selection_targets_only_the_acp_gateway_session() {
        let (selected, params) = openclaw_model_patch("session-id", "xai/grok-4.3").unwrap();
        assert_eq!(selected, "xai/grok-4.3");
        assert_eq!(params["key"], "acp-bridge:session-id");
        assert_eq!(params["model"], "xai/grok-4.3");

        let (selected, params) = openclaw_model_patch("agent:main:session", "Default").unwrap();
        assert_eq!(selected, "Default");
        assert_eq!(params["key"], "agent:main:session");
        assert!(params["model"].is_null());
    }

    #[test]
    fn openclaw_model_selection_rejects_non_catalog_identifiers() {
        assert!(
            openclaw_model_patch("session-id", "xai/model\n/model other")
                .unwrap_err()
                .contains("whitespace")
        );
    }

    #[test]
    fn openclaw_task_snapshot_keeps_only_spawned_runs_and_nested_children() {
        let tasks = vec![
            json!({
                "taskId": "root-task", "runId": "root-run", "kind": "subagent", "status": "running",
                "title": "Root", "createdAt": 1
            }),
            json!({
                "taskId": "child-task", "runId": "child-run", "parentTaskId": "root-task",
                "kind": "subagent", "status": "completed", "title": "Child", "createdAt": 2
            }),
            json!({
                "taskId": "internal-cli", "runId": "root-run", "parentTaskId": "root-task",
                "kind": "cli", "status": "completed", "title": "Internal wrapper", "createdAt": 3
            }),
            json!({
                "taskId": "unrelated-task", "runId": "other-run", "status": "running",
                "title": "Unrelated", "createdAt": 0
            }),
        ];
        let root_run_ids = HashSet::from(["root-run".to_string()]);

        let relevant = relevant_openclaw_tasks(&tasks, &root_run_ids);

        assert_eq!(relevant.len(), 2);
        assert_eq!(relevant[0]["runId"], "root-run");
        assert_eq!(relevant[1]["runId"], "child-run");
        assert_eq!(relevant[1]["parentRunId"], "root-run");
        assert!(!openclaw_task_is_terminal(&relevant[0]));
        assert!(openclaw_task_is_terminal(&relevant[1]));
    }

    #[test]
    fn reads_the_active_acp_model_before_deciding_to_switch() {
        assert_eq!(
            acp_current_model(&json!({"models": {"currentModelId": "grok-4.5"}})),
            Some("grok-4.5".into())
        );
        assert_eq!(acp_current_model(&json!({"models": {}})), None);
    }

    #[test]
    fn grok_uses_native_rules_and_disables_cross_session_memory_for_agents() {
        let mut request = crate::engine::test_request(ChatProvider::Grok);
        request.model = "grok-4.5".into();
        request.effort = Some("high".into());
        request.agent_instructions = Some("You are Dana.".into());

        assert_eq!(
            grok_arguments(&request).unwrap(),
            vec![
                "--rules",
                "You are Dana.",
                "--no-memory",
                "agent",
                "--model",
                "grok-4.5",
                "--reasoning-effort",
                "high",
                "stdio"
            ]
        );
        assert_eq!(request.prompt, "user prompt");
    }

    #[test]
    fn grok_updates_become_gui_turns_without_thoughts_or_tool_output() {
        let session_id = Uuid::new_v4().to_string();
        let mut transcript = GrokTranscript::default();
        let updates = [
            json!({"timestamp": 1_786_203_711.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"first prompt"}},"_meta":{"eventId":"user-1","agentTimestampMs":1_786_203_711_000.0}}}),
            json!({"timestamp": 1_786_203_712.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"private reasoning"}},"_meta":{"eventId":"thought","streamStartMs":100}}}),
            json!({"timestamp": 1_786_203_713.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"I will check. "}},"_meta":{"eventId":"agent-1","streamStartMs":100}}}),
            json!({"timestamp": 1_786_203_714.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}},"_meta":{"eventId":"agent-2","streamStartMs":100}}}),
            json!({"timestamp": 1_786_203_715.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"tool_call_update","content":[{"type":"content","content":{"type":"text","text":"secret tool output"}}]},"_meta":{"eventId":"tool"}}}),
            json!({"timestamp": 1_786_203_716.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Final answer"}},"_meta":{"eventId":"agent-3","streamStartMs":200}}}),
            json!({"timestamp": 1_786_203_717.0, "method":"_x.ai/session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"turn_completed"},"_meta":{"eventId":"complete"}}}),
            json!({"timestamp": 1_786_203_718.0, "method":"session/update", "params":{"sessionId":"other-session","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"wrong session"}},"_meta":{"eventId":"wrong"}}}),
            json!({"timestamp": 1_786_203_719.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"terminal prompt"}},"_meta":{"eventId":"user-2"}}}),
            json!({"timestamp": 1_786_203_720.0, "method":"session/update", "params":{"sessionId":session_id,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"terminal answer"}},"_meta":{"eventId":"agent-4","promptId":"prompt-2"}}}),
        ];
        for update in &updates {
            transcript.ingest(update, &session_id);
        }

        let turns = transcript.finish();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].native_id, "user-1");
        assert_eq!(turns[0].user_content, "first prompt");
        assert_eq!(
            turns[0].assistant_content,
            "I will check. Done.\n\nFinal answer"
        );
        assert_eq!(turns[1].native_id, "user-2");
        assert_eq!(turns[1].user_content, "terminal prompt");
        assert_eq!(turns[1].assistant_content, "terminal answer");
    }

    #[tokio::test]
    async fn finds_and_streams_groks_authoritative_updates() {
        let session_id = Uuid::new_v4();
        let root = std::env::temp_dir().join(format!("maxx-grok-session-test-{}", Uuid::new_v4()));
        let session = root
            .join("sessions")
            .join("%2Ftmp")
            .join(session_id.to_string());
        std::fs::create_dir_all(&session).unwrap();
        let path = session.join("updates.jsonl");
        std::fs::write(
            &path,
            [
                json!({"timestamp":1_786_203_711.0,"method":"session/update","params":{"sessionId":session_id,"update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"hello"}},"_meta":{"eventId":"user"}}}).to_string(),
                json!({"timestamp":1_786_203_712.0,"method":"session/update","params":{"sessionId":session_id,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"world"}},"_meta":{"eventId":"assistant","promptId":"prompt"}}}).to_string(),
                json!({"timestamp":1_786_203_713.0,"method":"_x.ai/session/update","params":{"sessionId":session_id,"update":{"sessionUpdate":"turn_completed"},"_meta":{"eventId":"complete"}}}).to_string(),
            ]
            .join("\n"),
        )
        .unwrap();

        assert_eq!(
            find_grok_updates(&root, &session_id.to_string())
                .await
                .unwrap(),
            path
        );
        let turns = read_grok_updates(&path, &session_id.to_string())
            .await
            .unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].user_content, "hello");
        assert_eq!(turns[0].assistant_content, "world");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn hermes_sqlite_messages_become_gui_turns_without_reasoning_or_tools() {
        let root = std::env::temp_dir().join(format!(
            "maxx-hermes-session-test-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("state.db");
        let session_id = Uuid::new_v4().to_string();
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE sessions (id TEXT PRIMARY KEY);
                 CREATE TABLE messages (
                    id INTEGER PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT,
                    timestamp REAL NOT NULL,
                    reasoning TEXT,
                    tool_calls TEXT,
                    active INTEGER NOT NULL DEFAULT 1
                 );",
            )
            .unwrap();
        connection
            .execute("INSERT INTO sessions (id) VALUES (?1)", [&session_id])
            .unwrap();
        for (id, role, content, active) in [
            (1, "user", "baseline prompt", 1),
            (2, "assistant", "", 1),
            (3, "tool", "private tool output", 1),
            (4, "assistant", "baseline answer", 1),
            (5, "user", "discarded branch", 0),
            (6, "assistant", "discarded answer", 0),
            (7, "user", "terminal prompt", 1),
            (8, "assistant", "working", 1),
            (9, "assistant", "native answer", 1),
        ] {
            connection
                .execute(
                    "INSERT INTO messages
                     (id, session_id, role, content, timestamp, reasoning, tool_calls, active)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'private reasoning', '[]', ?6)",
                    rusqlite::params![
                        id,
                        session_id,
                        role,
                        content,
                        1_786_203_700.0 + id as f64,
                        active
                    ],
                )
                .unwrap();
        }
        drop(connection);

        let turns = read_hermes_session(&path, &session_id).await.unwrap();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].native_id, "hermes-message-1");
        assert_eq!(turns[0].user_content, "baseline prompt");
        assert_eq!(turns[0].assistant_content, "baseline answer");
        assert_eq!(turns[1].native_id, "hermes-message-7");
        assert_eq!(turns[1].user_content, "terminal prompt");
        assert_eq!(turns[1].assistant_content, "working\n\nnative answer");
        assert_eq!(turns[0].started_at.unix_seconds(), 1_786_203_701.0);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn acp_harnesses_without_privileged_instructions_reject_custom_agents() {
        let mut hermes = crate::engine::test_request(ChatProvider::Hermes);
        hermes.agent_instructions = Some("You are Dana.".into());
        assert!(hermes_arguments(&hermes)
            .unwrap_err()
            .contains("cannot run Maxx custom agents safely"));

        let mut openclaw = crate::engine::test_request(ChatProvider::Openclaw);
        openclaw.agent_instructions = Some("You are Dana.".into());
        assert!(openclaw_arguments(&openclaw)
            .unwrap_err()
            .contains("cannot run Maxx custom agents safely"));
    }

    #[tokio::test(start_paused = true)]
    async fn prompt_timeout_resets_when_acp_progress_arrives() {
        let (response_tx, response_rx) = oneshot::channel();
        let (activity_tx, activity_rx) = watch::channel(0);
        let waiter = tokio::spawn(wait_for_rpc_response(
            response_rx,
            activity_rx,
            ACP_REQUEST_TIMEOUT,
            RpcTimeoutPolicy::Inactivity,
        ));
        tokio::task::yield_now().await;

        tokio::time::advance(Duration::from_secs(599)).await;
        activity_tx.send_modify(|version| *version += 1);
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(599)).await;
        response_tx
            .send(Ok(json!({"stopReason": "end_turn"})))
            .unwrap();

        match waiter.await.unwrap() {
            RpcWaitOutcome::Response(Ok(response)) => {
                assert_eq!(response["stopReason"], "end_turn");
            }
            _ => panic!("active prompt should outlive the original absolute deadline"),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn control_request_timeout_remains_absolute() {
        let (_response_tx, response_rx) = oneshot::channel();
        let (activity_tx, activity_rx) = watch::channel(0);
        let waiter = tokio::spawn(wait_for_rpc_response(
            response_rx,
            activity_rx,
            ACP_REQUEST_TIMEOUT,
            RpcTimeoutPolicy::Absolute,
        ));
        tokio::task::yield_now().await;

        tokio::time::advance(Duration::from_secs(599)).await;
        activity_tx.send_modify(|version| *version += 1);
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(1)).await;

        assert!(matches!(waiter.await.unwrap(), RpcWaitOutcome::TimedOut));
    }

    #[tokio::test]
    async fn timed_out_session_drops_transport_state_and_pending_requests() {
        let session = test_session();
        let (pending_tx, pending_rx) = oneshot::channel();
        {
            let mut state = session.state.lock().await;
            state.session_id = Some("stale-session".into());
            state.current_model = Some("stale-model".into());
            state.supports_load_session = true;
            state.supports_http_mcp = true;
            state.normalizer.session_id = Some("stale-session".into());
            state.pending.insert("other-request".into(), pending_tx);
        }

        reset_timed_out_session(&session, "timed-out-request", "session/prompt").await;

        let state = session.state.lock().await;
        assert!(state.process.is_none());
        assert!(state.session_id.is_none());
        assert!(state.current_model.is_none());
        assert!(state.normalizer.session_id.is_none());
        assert!(!state.supports_load_session);
        assert!(!state.supports_http_mcp);
        assert!(state.pending.is_empty());
        drop(state);
        assert_eq!(
            pending_rx.await.unwrap().unwrap_err(),
            "ACP session reset after session/prompt timed out"
        );
    }
}
