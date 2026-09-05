use maxx_core::{contract::*, normalize::ProviderEventDraft, persist::*, TurnStamper};
use maxx_lib::{
    browser_runtime::{BrowserRuntime, FakeBrowserEngine},
    events::EventSink,
    state::AppState,
};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

#[derive(Default)]
struct Events(Mutex<Vec<(String, serde_json::Value)>>);
impl EventSink for Events {
    fn emit_value(&self, name: &str, payload: serde_json::Value) {
        self.0.lock().unwrap().push((name.into(), payload));
    }
}
struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("maxx-p1-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
async fn browser(root: &Directory) -> Arc<BrowserRuntime> {
    BrowserRuntime::start(
        Arc::new(FakeBrowserEngine::default()),
        root.0.join("artifacts"),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn corrupt_workspace_is_preserved_and_missing_workspace_can_start() {
    let root = Directory::new();
    let path = root.0.join("workspace.json");
    let original = b"{damaged but recoverable history";
    std::fs::write(&path, original).unwrap();
    let b = browser(&root).await;
    let result = AppState::load_from(
        WorkspacePersistence::new(&path),
        b.clone(),
        Arc::new(Events::default()),
    );
    assert!(result.is_err());
    assert_eq!(std::fs::read(&path).unwrap(), original);
    let missing = WorkspacePersistence::new(root.0.join("new/workspace.json"));
    let app = AppState::load_from(missing, b, Arc::new(Events::default())).unwrap();
    app.save().await.unwrap();
    assert!(app.persistence.path.is_file());
}

#[tokio::test]
async fn failed_mutation_reports_error_and_retry_persists_in_memory_work() {
    let root = Directory::new();
    let blocker = root.0.join("blocked");
    std::fs::write(&blocker, b"file").unwrap();
    let events = Arc::new(Events::default());
    let app = Arc::new(AppState::from_document(
        WorkspaceDocument::default(),
        WorkspacePersistence::new(blocker.join("workspace.json")),
        browser(&root).await,
        events.clone(),
    ));
    let result = maxx_lib::commands::set_runtime_favorite(
        app.clone(),
        RuntimeFavorite {
            provider: ChatProvider::Claude,
            model: "saved-on-retry".into(),
            source: None,
        },
        true,
    )
    .await;
    assert!(result.is_err());
    assert!(app.persistence_error.lock().await.is_some());
    assert!(events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|(name, payload)| name == "workspace://persistence" && payload["error"].is_string()));
    std::fs::remove_file(&blocker).unwrap();
    app.save().await.unwrap();
    assert!(app.persistence_error.lock().await.is_none());
    assert_eq!(
        app.persistence.load().unwrap().document.runtime_favorites[0].model,
        "saved-on-retry"
    );
}

#[test]
fn saved_retention_preserves_old_and_large_assistant_events() {
    let root = Directory::new();
    let mut t = ChatThread::new("history".into(), ChatProvider::Claude, "Default".into());
    let mut s = TurnStamper::new(Uuid::new_v4(), t.id, Uuid::new_v4());
    let text = "complete answer ".repeat(6000);
    let e = s
        .stamp(ProviderEventDraft::AssistantDelta(text.clone()))
        .remove(0);
    t.messages.push(ChatMessage {
        id: Uuid::new_v4(),
        role: ChatRole::Assistant,
        content: text.clone(),
        attachments: vec![],
        annotations: vec![],
        text_selections: vec![],
        created_at: e.occurred_at,
        source_event_id: Some(e.id),
        agent_id: None,
    });
    let source = e.id;
    t.runtime_events.push(e);
    for _ in 0..5001 {
        t.runtime_events
            .extend(s.stamp(ProviderEventDraft::Status("diagnostic".into())));
    }
    let mut d = WorkspaceDocument::default();
    d.projects.push(ChatProject {
        id: Uuid::new_v4(),
        folder_path: root.0.to_string_lossy().into(),
        threads: vec![t],
    });
    let p = WorkspacePersistence::new(root.0.join("workspace.json"));
    p.save(&d).unwrap();
    let loaded = p.load().unwrap().document;
    let t = &loaded.projects[0].threads[0];
    assert_eq!(
        t.runtime_events
            .iter()
            .find(|e| e.id == source)
            .unwrap()
            .payload
            .text
            .as_deref(),
        Some(text.as_str())
    );
    assert_eq!(t.runtime_events.len(), 5001); // transcript plus 5,000 recent diagnostics
}

#[tokio::test]
async fn concurrent_commands_reject_before_mutating_the_active_chat() {
    let root = Directory::new();
    let mut doc = WorkspaceDocument::default();
    let t = ChatThread::new("active".into(), ChatProvider::Claude, "Default".into());
    let tid = t.id;
    let pid = Uuid::new_v4();
    doc.projects.push(ChatProject {
        id: pid,
        folder_path: root.0.to_string_lossy().into(),
        threads: vec![t],
    });
    let app = Arc::new(AppState::from_document(
        doc,
        WorkspacePersistence::new(root.0.join("workspace.json")),
        browser(&root).await,
        Arc::new(Events::default()),
    ));
    let first = Uuid::new_v4();
    app.runtime
        .track_turn(pid, tid, first, ChatProvider::Claude)
        .await
        .unwrap();
    let before = app.workspace.lock().await.clone();
    let (a, b) = tokio::join!(
        maxx_lib::commands::send_prompt(
            app.clone(),
            pid,
            tid,
            "a".into(),
            vec![],
            vec![],
            vec![],
            vec![]
        ),
        maxx_lib::commands::send_prompt(
            app.clone(),
            pid,
            tid,
            "b".into(),
            vec![],
            vec![],
            vec![],
            vec![]
        )
    );
    assert!(a.is_err() && b.is_err());
    assert_eq!(app.workspace.lock().await.projects, before.projects);
    assert_eq!(app.runtime.active_turns().await[0].turn_id, first);
    assert!(app
        .runtime
        .track_turn(pid, tid, Uuid::new_v4(), ChatProvider::Claude)
        .await
        .is_err());
}

#[tokio::test]
async fn rejecting_concurrent_native_turn_preserves_original_output() {
    use maxx_lib::engine::{runtime::Runtime, TurnRequest};
    use std::time::Duration;
    let root = Directory::new();
    let runtime = Runtime::without_browser();
    let mut profile = ProviderProfile::default_for(ChatProvider::Claude);
    profile.executable_path = Some(format!(
        "{}/tests/fixtures/fake_concurrent_claude.py",
        env!("CARGO_MANIFEST_DIR")
    ));
    let request = TurnRequest {
        turn_id: Uuid::new_v4(),
        thread_id: Uuid::new_v4(),
        provider_instance_id: profile.id,
        provider: ChatProvider::Claude,
        model: "Default".into(),
        effort: None,
        speed: None,
        agent_instructions: None,
        initial_history: vec![],
        prompt: "first".into(),
        attachments: vec![],
        working_directory: root.0.to_string_lossy().into(),
        session_id: None,
        ephemeral: false,
        unattended: false,
        auto_approve_tools: false,
        agent_id: None,
        host_tools: vec![],
        profile,
    };
    let mut first = runtime.events_for(Uuid::nil(), request.clone()).await;
    loop {
        let e = tokio::time::timeout(Duration::from_secs(10), first.recv())
            .await
            .unwrap()
            .unwrap();
        if e.payload.text.as_deref() == Some("before") {
            break;
        }
    }
    let mut next = request.clone();
    next.turn_id = Uuid::new_v4();
    next.session_id = Some("review-session".into());
    let mut second = runtime.events_for(Uuid::nil(), next).await;
    let mut failed = false;
    while let Some(e) = tokio::time::timeout(Duration::from_secs(5), second.recv())
        .await
        .unwrap()
    {
        if e.kind.is(RuntimeEventKind::TURN_TERMINAL) {
            failed = e.payload.terminal_state == Some(ProviderTurnTerminalState::Failed);
        }
    }
    assert!(failed);
    std::fs::write(root.0.join("release"), b"go").unwrap();
    let mut after = false;
    let mut completed = false;
    while let Some(e) = tokio::time::timeout(Duration::from_secs(10), first.recv())
        .await
        .unwrap()
    {
        after |= e.payload.text.as_deref() == Some("after");
        completed |= e.payload.terminal_state == Some(ProviderTurnTerminalState::Completed);
    }
    assert!(after && completed);
    runtime.shutdown().await;
}
