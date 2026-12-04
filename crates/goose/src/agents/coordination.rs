use super::{subagent_handler::ForegroundSubagentRunner, Agent};
use crate::conversation::message::{Message, MessageContent};
use crate::session::{Session, SessionManager};
use anyhow::{bail, Context, Result};
use futures::StreamExt;
use goose_agent::subagent::{SubagentOutcome, SubagentUpdate};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

static HOSTS: Lazy<Mutex<HashMap<String, Weak<Agent>>>> = Lazy::new(Default::default);
static TASKS: Lazy<Mutex<HashMap<String, Arc<Task>>>> = Lazy::new(Default::default);

pub(crate) fn bind(session_id: &str, agent: &Arc<Agent>) {
    let mut hosts = HOSTS.lock().unwrap();
    hosts.retain(|_, host| host.strong_count() > 0);
    hosts.insert(session_id.to_owned(), Arc::downgrade(agent));
}

struct Task {
    owner: String,
    cancel: CancellationToken,
    state: Mutex<Value>,
    changed: Notify,
}

fn task(owner: &str, id: &str) -> Result<Arc<Task>> {
    let task =
        TASKS.lock().unwrap().get(id).cloned().context(
            "Unknown background agent ID; runtime state is reset on application restart",
        )?;
    if task.owner != owner {
        bail!("Subagent does not belong to this chat");
    }
    Ok(task)
}

pub(crate) fn host(owner: &str) -> Result<Arc<Agent>> {
    HOSTS
        .lock()
        .unwrap()
        .get(owner)
        .and_then(Weak::upgrade)
        .context("Parent agent is not active")
}

pub(crate) fn list(owner: &str) -> Vec<Value> {
    TASKS
        .lock()
        .unwrap()
        .values()
        .filter(|task| task.owner == owner)
        .map(|task| task.state.lock().unwrap().clone())
        .collect()
}

pub(crate) async fn stop_owner(owner: &str) -> Result<()> {
    let tasks: Vec<_> = TASKS
        .lock()
        .unwrap()
        .iter()
        .filter(|(id, task)| task.owner == owner || id.as_str() == owner)
        .map(|(_, task)| Arc::clone(task))
        .collect();
    for task in &tasks {
        task.cancel.cancel();
    }
    for _ in 0..100 {
        if tasks
            .iter()
            .all(|task| task.state.lock().unwrap()["status"] != "running")
        {
            TASKS
                .lock()
                .unwrap()
                .retain(|id, task| task.owner != owner && id != owner);
            HOSTS.lock().unwrap().remove(owner);
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    bail!("Background agents are still stopping; retry deletion shortly")
}

pub(crate) async fn start(owner: &str, child: Session) -> Result<Value> {
    let agent = host(owner)?;
    let id = child.id.clone();
    let task_text = child
        .conversation
        .as_ref()
        .and_then(|conversation| conversation.messages().first())
        .map(Message::as_concat_text)
        .unwrap_or_default();
    let task_text: String = task_text.chars().take(1200).collect();
    let initial = json!({"agent_id":id,"status":"running","task":task_text,"result":null});
    let task = Arc::new(Task {
        owner: owner.to_owned(),
        cancel: CancellationToken::new(),
        state: Mutex::new(initial.clone()),
        changed: Notify::new(),
    });
    {
        let mut tasks = TASKS.lock().unwrap();
        if tasks
            .values()
            .filter(|task| task.owner == owner && task.state.lock().unwrap()["status"] == "running")
            .count()
            >= 8
        {
            bail!("Maximum 8 running background agents per chat");
        }
        if tasks
            .get(&id)
            .is_some_and(|task| task.state.lock().unwrap()["status"] == "running")
        {
            bail!("Agent is already running");
        }
        if tasks.len() >= 256 {
            tasks.retain(|_, task| task.state.lock().unwrap()["status"] == "running");
        }
        tasks.insert(id.clone(), Arc::clone(&task));
    }
    tokio::spawn(async move {
        let cancel = task.cancel.clone();
        let mut updates = ForegroundSubagentRunner::new(agent).spawn(child, cancel.clone());
        let mut outcome = None;
        let mut needs_input = false;
        while let Some(update) = updates.next().await {
            match update {
                SubagentUpdate::Finished(value) => {
                    outcome = Some(value);
                    break;
                }
                SubagentUpdate::ToParent(message) => {
                    if message
                        .content
                        .iter()
                        .any(|content| matches!(content, MessageContent::ActionRequired(_)))
                    {
                        needs_input = true;
                        cancel.cancel();
                    }
                }
                _ => {}
            }
        }
        let (status, result) = if needs_input {
            ("needs_input", "Subagent requires a permission or clarification. Open its chat to review, then resume explicitly.".to_owned())
        } else {
            match outcome {
                Some(SubagentOutcome::Completed(output)) => ("completed", output),
                Some(SubagentOutcome::Failed(error)) => ("failed", error),
                Some(SubagentOutcome::Cancelled) => ("stopped", "Stopped".to_owned()),
                None => ("failed", "Subagent ended without an outcome".to_owned()),
            }
        };
        let mut state = task.state.lock().unwrap();
        *state = json!({"agent_id":id,"task":task_text,"status":status,"result":result.chars().take(40000).collect::<String>(),"truncated":result.chars().count()>40000});
        drop(state);
        task.changed.notify_waiters();
    });
    Ok(initial)
}

pub(crate) async fn control(
    manager: &SessionManager,
    owner: &str,
    operation: &str,
    id: Option<&str>,
    message: Option<&str>,
    wait_ms: u64,
    cancel: CancellationToken,
) -> Result<Value> {
    if operation == "list_agents" {
        return Ok(json!({"agents":list(owner)}));
    }
    let id = id.context("agent_id is required")?;
    let task = task(owner, id)?;
    let notified = task.changed.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    let running = task.state.lock().unwrap()["status"] == "running";
    if operation == "send_message" {
        let message = message
            .filter(|message| !message.trim().is_empty())
            .context("message is required")?;
        if message.len() > 100000 {
            bail!("Message exceeds 100000 bytes");
        }
        if running {
            host(owner)?
                .steer(id, Message::user().with_text(message))
                .await;
            return Ok(
                json!({"agent_id":id,"status":"running","message_queued":true,"delivery":"next safe turn boundary"}),
            );
        }
        let state = task.state.lock().unwrap().clone();
        if state["status"] == "completed" {
            bail!("Agent completed; spawn a new task with its result as context");
        }
        manager
            .add_message(id, &Message::user().with_text(message))
            .await?;
        return start(owner, manager.get_session(id, true).await?).await;
    }
    if operation == "interrupt_agent" {
        task.cancel.cancel();
    }
    if running && (operation == "wait_agent" || operation == "interrupt_agent") {
        let duration = if operation == "interrupt_agent" {
            2000
        } else {
            wait_ms.min(30000)
        };
        tokio::select! { _ = &mut notified => {}, _ = tokio::time::sleep(Duration::from_millis(duration)) => {}, _ = cancel.cancelled() => bail!("Wait cancelled") }
    }
    let state = task.state.lock().unwrap().clone();
    Ok(state)
}
