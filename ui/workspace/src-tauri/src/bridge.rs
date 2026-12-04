use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use tauri::{Emitter, State};

struct Process {
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct AgentBridge(Mutex<Option<Process>>);

impl AgentBridge {
    pub fn stop(&self) {
        if let Some(mut process) = self.0.lock().unwrap().take() {
            let _ = process.child.kill();
            let _ = process.child.wait();
        }
    }
}

#[tauri::command]
pub fn agent_start(app: tauri::AppHandle, state: State<'_, AgentBridge>) -> Result<(), String> {
    let mut slot = state.0.lock().unwrap();
    if let Some(process) = slot.as_mut() {
        if process
            .child
            .try_wait()
            .map_err(|e| e.to_string())?
            .is_none()
        {
            return Ok(());
        }
        *slot = None;
    }
    let mut command = Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
    command
        .arg("--agent")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let stdin = child.stdin.take().ok_or("Agent stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("Agent stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Agent stderr unavailable")?;
    *slot = Some(Process { child, stdin });
    let events = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(line) => match serde_json::from_str::<Value>(&line) {
                    Ok(message) => {
                        let _ = events.emit("agent-message", message);
                    }
                    Err(_) => {
                        let _ = events.emit("agent-diagnostic", line);
                    }
                },
                Err(error) => {
                    let _ = events.emit("agent-diagnostic", error.to_string());
                    break;
                }
            }
        }
        let _ = events.emit("agent-exit", ());
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = app.emit("agent-diagnostic", line);
        }
    });
    Ok(())
}

#[tauri::command]
pub fn agent_send(message: Value, state: State<'_, AgentBridge>) -> Result<(), String> {
    let mut slot = state.0.lock().unwrap();
    let process = slot.as_mut().ok_or("Agent is not running")?;
    let mut bytes = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    process.stdin.write_all(&bytes).map_err(|e| e.to_string())?;
    process.stdin.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agent_stop(state: State<'_, AgentBridge>) {
    state.stop();
}
