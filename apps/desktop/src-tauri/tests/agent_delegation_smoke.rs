use maxx_core::contract::{AppleDate, ChatProvider};
use maxx_core::persist::{
    AgentDefinition, AgentDelegationStatus, ChatMessage, ChatProject, ChatRole, ChatThread,
    WorkspaceDocument, WorkspacePersistence,
};
use maxx_lib::agent_service::{AgentDelegationService, AgentScope};
use maxx_lib::browser_runtime::{BrowserRuntime, FakeBrowserEngine};
use maxx_lib::events::EventSink;
use maxx_lib::state::AppState;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

#[derive(Default)]
struct NoopEvents;

impl EventSink for NoopEvents {
    fn emit_value(&self, _event: &str, _payload: Value) {}
}

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("maxx-agent-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn message(content: &str) -> ChatMessage {
    ChatMessage {
        id: Uuid::new_v4(),
        role: ChatRole::User,
        content: content.into(),
        attachments: Vec::new(),
        annotations: Vec::new(),
        text_selections: Vec::new(),
        created_at: AppleDate::now(),
        source_event_id: None,
        agent_id: None,
    }
}

#[tokio::test]
async fn fake_omp_agent_runs_in_an_owned_depth_one_child_chat_and_reuses_its_session() {
    let directory = TestDirectory::new();
    let browser = BrowserRuntime::start(
        Arc::new(FakeBrowserEngine::default()),
        directory.path().join("browser-artifacts"),
    )
    .await
    .unwrap();
    let events: Arc<dyn EventSink> = Arc::new(NoopEvents);

    let project_id = Uuid::new_v4();
    let mut parent = ChatThread::new("Coordinator".into(), ChatProvider::Codex, "default".into());
    parent.working_directory = Some(directory.path().to_string_lossy().into_owned());
    parent.messages.push(message("private parent transcript"));
    let parent_id = parent.id;
    let other_parent = ChatThread::new(
        "Other coordinator".into(),
        ChatProvider::Codex,
        "default".into(),
    );
    let other_parent_id = other_parent.id;

    let agent_id = Uuid::new_v4();
    let mut document = WorkspaceDocument::default();
    let omp_profile = document
        .provider_profiles
        .iter_mut()
        .find(|profile| profile.provider == ChatProvider::Omp)
        .unwrap();
    omp_profile.executable_path = Some(format!(
        "{}/tests/fixtures/fake_omp_acp.py",
        env!("CARGO_MANIFEST_DIR")
    ));
    omp_profile
        .environment
        .insert("FAKE_OMP_EXPECT_MODEL".into(), "sparky/deepseek".into());
    omp_profile
        .environment
        .insert("FAKE_OMP_EXPECT_THINKING".into(), "high".into());
    omp_profile
        .environment
        .insert("FAKE_OMP_EXPECT_AGENT_NAME".into(), "Bob".into());
    omp_profile.environment.insert(
        "FAKE_OMP_EXPECT_AGENT_INSTRUCTIONS".into(),
        "Implement carefully and verify the result.".into(),
    );
    omp_profile
        .environment
        .insert("FAKE_OMP_EXPECT_AUTO_APPROVE".into(), "1".into());
    document.agents.push(AgentDefinition {
        id: agent_id,
        name: "Bob".into(),
        instructions: "Implement carefully and verify the result.".into(),
        provider: ChatProvider::Omp,
        model: "sparky/deepseek".into(),
        effort: Some("high".into()),
        speed: None,
        color_hex: "#000000".into(),
        emoji: None,
        image_path: None,
        created_at: AppleDate::now(),
        updated_at: AppleDate::now(),
    });
    document.projects.push(ChatProject {
        id: project_id,
        folder_path: directory.path().to_string_lossy().into_owned(),
        threads: vec![parent, other_parent],
    });

    let app = Arc::new(AppState::from_document(
        document,
        WorkspacePersistence::new(directory.path().join("workspace.json")),
        browser.clone(),
        events.clone(),
    ));
    let agents = AgentDelegationService::start(events).await.unwrap();
    agents.bind_app(&app).await.unwrap();
    app.runtime.set_agent_service(agents.clone());
    let scope = AgentScope {
        project_id,
        parent_thread_id: parent_id,
    };

    let task = "Implement feature XYZ exactly as specified.";
    let started = tokio::time::timeout(
        Duration::from_secs(5),
        agents.start_agent(&scope, agent_id, task.into()),
    )
    .await
    .expect("start_agent deadlocked")
    .unwrap();
    assert_eq!(started.provider, ChatProvider::Omp);
    assert_eq!(started.model, "sparky/deepseek");
    assert_eq!(started.effort.as_deref(), Some("high"));
    assert_eq!(
        started.provider_instance_id,
        ChatProvider::Omp.default_instance_id()
    );

    let first = agents
        .wait_for_agents(&scope, vec![started.id], 10_000)
        .await
        .unwrap();
    assert!(!first.timed_out);
    assert_eq!(first.agents[0].status, AgentDelegationStatus::Completed);
    assert_eq!(first.agents[0].output.as_deref(), Some("OMP configured"));

    // A direct turn on the child must reject a delegated follow-up before any mutation.
    let direct_turn = Uuid::new_v4();
    app.runtime.track_turn(project_id, started.child_thread_id, direct_turn, ChatProvider::Omp).await.unwrap();
    let before = app.workspace.lock().await.projects.clone();
    assert!(agents.send_to_agent(&scope, started.id, "Rejected follow-up".into()).await.is_err());
    assert_eq!(app.workspace.lock().await.projects, before);
    app.runtime.finish_turn(direct_turn).await;

    let coordinator_turn = Uuid::new_v4();
    app.workspace.lock().await.projects.iter_mut().find(|p| p.id == project_id).unwrap()
        .threads.iter_mut().find(|t| t.id == parent_id).unwrap().last_turn_id = Some(coordinator_turn);
    let follow_up = agents
        .send_to_agent(&scope, started.id, "Fix the remaining tests.".into())
        .await
        .unwrap();
    assert_eq!(follow_up.attempt, 2);
    assert_eq!(app.workspace.lock().await.projects.iter().find(|p| p.id == project_id).unwrap()
        .threads.iter().find(|t| t.id == parent_id).unwrap().delegations[0].parent_turn_id, Some(coordinator_turn));
    assert_eq!(follow_up.child_thread_id, started.child_thread_id);
    let second = agents
        .wait_for_agents(&scope, vec![started.id], 10_000)
        .await
        .unwrap();
    assert!(!second.timed_out);
    assert_eq!(second.agents[0].status, AgentDelegationStatus::Completed);

    let other_scope = AgentScope {
        project_id,
        parent_thread_id: other_parent_id,
    };
    assert!(agents.read_agent(&other_scope, started.id).await.is_err());

    let workspace = app.workspace.lock().await;
    let project = workspace
        .projects
        .iter()
        .find(|project| project.id == project_id)
        .unwrap();
    let parent = project
        .threads
        .iter()
        .find(|thread| thread.id == parent_id)
        .unwrap();
    let durable = parent
        .delegations
        .iter()
        .find(|delegation| delegation.id == started.id)
        .unwrap();
    assert_eq!(
        durable.agent_instructions,
        "Implement carefully and verify the result."
    );
    let child = project
        .threads
        .iter()
        .find(|thread| thread.id == started.child_thread_id)
        .unwrap();
    assert_eq!(child.parent_thread_id, Some(parent_id));
    assert_eq!(child.working_directory, parent.working_directory);
    assert_eq!(child.model, "sparky/deepseek");
    assert_eq!(child.effort.as_deref(), Some("high"));
    assert_eq!(
        child.provider_session_id.as_deref(),
        Some("fake-omp-session-1")
    );
    let user_prompts = child
        .messages
        .iter()
        .filter(|message| message.role == ChatRole::User)
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>();
    assert_eq!(user_prompts, [task, "Fix the remaining tests."]);
    assert!(!child
        .messages
        .iter()
        .any(|message| message.content.contains("private parent transcript")));
    drop(workspace);

    // Cancelling a finished delegation is idempotent and cannot rewrite its
    // completed terminal state.
    let cancelled_once = agents.cancel_agent(&scope, started.id).await.unwrap();
    let cancelled_twice = agents.cancel_agent(&scope, started.id).await.unwrap();
    assert_eq!(cancelled_once.status, AgentDelegationStatus::Completed);
    assert_eq!(cancelled_twice, cancelled_once);

    agents.shutdown().await;
    app.runtime.shutdown().await;
    browser.shutdown().await.unwrap();
}
