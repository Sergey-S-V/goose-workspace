use crate::files::{data_dir, Workspace};
use anyhow::{bail, Result};
use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::Mutex;
use tauri::{Emitter, State};

struct Terminal {
    generation: uuid::Uuid,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
}

impl Terminal {
    fn stop(&mut self) {
        let _ = self.writer.write_all(b"\x03");
        #[cfg(windows)]
        if let Some(pid) = self.pid {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill.exe")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x08000000)
                .output();
        }
        let _ = self.killer.kill();
    }
}

#[derive(Default)]
pub struct Terminals(Mutex<HashMap<String, Terminal>>);

impl Terminals {
    pub fn stop_all(&self) {
        for (_, mut terminal) in self.0.lock().unwrap().drain() {
            terminal.stop();
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalOutput {
    id: String,
    data: String,
    offset: u64,
}

fn history_path(app: &tauri::AppHandle, id: &str) -> Result<std::path::PathBuf> {
    let id = uuid::Uuid::parse_str(id)?;
    let directory = data_dir(app)?.join("terminals");
    std::fs::create_dir_all(&directory)?;
    Ok(directory.join(format!("{id}.log")))
}

#[tauri::command]
pub async fn terminal_start(
    app: tauri::AppHandle,
    root: String,
    id: String,
    workspace: State<'_, Workspace>,
    terminals: State<'_, Terminals>,
) -> Result<String, String> {
    (|| -> Result<String> {
        let root = workspace.root(&root)?;
        let history = history_path(&app, &id)?;
        let mut terminals = terminals.0.lock().unwrap();
        if terminals.contains_key(&id) {
            return Ok(id);
        }
        let mut log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&history)?;
        let mut offset = log.metadata()?.len();
        let generation = uuid::Uuid::new_v4();
        let pair = native_pty_system().openpty(PtySize {
            rows: 28,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        #[cfg(windows)]
        let mut command = {
            let mut command = CommandBuilder::new("powershell.exe");
            command.args([
                "-NoLogo",
                "-NoProfile",
                "-NoExit",
                "-Command",
                "if (Get-Module PSReadLine) { Set-PSReadLineOption -HistorySaveStyle SaveNothing }",
            ]);
            command
        };
        #[cfg(not(windows))]
        let mut command =
            CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()));
        command.cwd(root);
        command.env("TERM", "xterm-256color");
        let mut child = pair.slave.spawn_command(command)?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        terminals.insert(
            id.clone(),
            Terminal {
                generation,
                master: pair.master,
                writer,
                killer: child.clone_killer(),
                pid: child.process_id(),
            },
        );
        let events = app.clone();
        let output_id = id.clone();
        std::thread::spawn(move || {
            let mut bytes = [0u8; 8192];
            while let Ok(count) = reader.read(&mut bytes) {
                if count == 0 {
                    break;
                }
                if let Err(error) = log.write_all(&bytes[..count]) {
                    let _ = events.emit(
                        "terminal-history-error",
                        serde_json::json!({"id": output_id, "message": error.to_string()}),
                    );
                }
                offset += count as u64;
                let _ = events.emit(
                    "terminal-output",
                    TerminalOutput {
                        id: output_id.clone(),
                        data: base64::engine::general_purpose::STANDARD.encode(&bytes[..count]),
                        offset,
                    },
                );
            }
        });
        let exit_id = id.clone();
        std::thread::spawn(move || {
            let status = child.wait().map(|s| s.exit_code()).unwrap_or(1);
            use tauri::Manager;
            let terminals = app.state::<Terminals>();
            let mut entries = terminals.0.lock().unwrap();
            if !entries
                .get(&exit_id)
                .is_some_and(|terminal| terminal.generation == generation)
            {
                return;
            }
            entries.remove(&exit_id);
            drop(entries);
            let _ = app.emit(
                "terminal-exit",
                serde_json::json!({ "id": exit_id, "status": status }),
            );
        });
        Ok(id)
    })()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn terminal_write(
    id: String,
    data: String,
    state: State<'_, Terminals>,
) -> Result<(), String> {
    let mut terminals = state.0.lock().unwrap();
    let terminal = terminals.get_mut(&id).ok_or("Terminal is closed")?;
    terminal
        .writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    terminal.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn terminal_resize(
    id: String,
    rows: u16,
    cols: u16,
    state: State<'_, Terminals>,
) -> Result<(), String> {
    let terminals = state.0.lock().unwrap();
    let terminal = terminals.get(&id).ok_or("Terminal is closed")?;
    terminal
        .master
        .resize(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn terminal_stop(id: String, state: State<'_, Terminals>) -> Result<(), String> {
    if let Some(mut terminal) = state.0.lock().unwrap().remove(&id) {
        terminal.stop();
    }
    Ok(())
}

#[tauri::command]
pub async fn terminal_history(
    app: tauri::AppHandle,
    id: String,
) -> Result<serde_json::Value, String> {
    (|| -> Result<serde_json::Value> {
        let path = history_path(&app, &id)?;
        if !path.exists() {
            return Ok(serde_json::json!({"data":"", "offset":0}));
        }
        let mut file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        if size > 2 * 1024 * 1024 {
            file.seek(SeekFrom::End(-2 * 1024 * 1024))?;
        }
        let mut bytes = Vec::new();
        let start = file.stream_position()?;
        file.take(size - start).read_to_end(&mut bytes)?;
        if bytes.len() > 2 * 1024 * 1024 {
            bail!("History exceeds preview limit");
        }
        Ok(serde_json::json!({"offset": start + bytes.len() as u64, "data":base64::engine::general_purpose::STANDARD.encode(bytes)}))
    })()
    .map_err(|e| e.to_string())
}
