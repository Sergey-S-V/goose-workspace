use super::shell::build_shell_command;
use super::shell_process::ShellProcess;
use anyhow::{bail, Context, Result};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

const OUTPUT_CAPACITY: usize = 1024 * 1024;

#[derive(Deserialize, JsonSchema)]
pub(super) struct StartParams {
    pub command: String,
    /// Maximum lifetime; defaults to one hour, capped at 24 hours.
    pub timeout_secs: Option<u64>,
}
#[derive(Deserialize, JsonSchema)]
pub(super) struct ProcessParams {
    pub process_id: String,
    /// Byte offset from the preceding poll's next_offset. Zero reads retained output.
    pub offset: Option<usize>,
    /// Wait for new output or completion, at most 30 seconds.
    pub wait_ms: Option<u64>,
    /// Text written exactly to stdin. Include a newline to submit a line.
    pub data: Option<String>,
    #[serde(default)]
    pub close_stdin: bool,
}
#[derive(Default)]
struct Output {
    bytes: Vec<u8>,
    base: usize,
    status: Option<String>,
    exit_code: Option<i32>,
}
impl Output {
    fn append(&mut self, bytes: &[u8]) {
        self.bytes.extend_from_slice(bytes);
        if self.bytes.len() > OUTPUT_CAPACITY {
            let count = self.bytes.len() - OUTPUT_CAPACITY;
            self.bytes.drain(..count);
            self.base += count;
        }
    }
}
struct ManagedProcess {
    owner: String,
    output: Mutex<Output>,
    stdin: Mutex<Option<tokio::process::ChildStdin>>,
    cancel: CancellationToken,
    changed: Notify,
}
#[derive(Default)]
pub(super) struct Processes(Mutex<HashMap<String, Arc<ManagedProcess>>>);

async fn read_output(reader: impl AsyncRead + Unpin, process: Arc<ManagedProcess>) {
    let mut reader = reader;
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(count) => {
                process.output.lock().await.append(&buffer[..count]);
                process.changed.notify_waiters();
            }
            Err(error) => {
                process
                    .output
                    .lock()
                    .await
                    .append(format!("\n[Output error: {error}]\n").as_bytes());
                break;
            }
        }
    }
}

impl Processes {
    pub(super) async fn start(
        &self,
        params: StartParams,
        cwd: Option<&Path>,
        owner: &str,
    ) -> Result<Value> {
        let mut registry = self.0.lock().await;
        let mut finished = Vec::new();
        let mut active = 0;
        for (id, process) in registry.iter() {
            if process.owner == owner {
                if process.output.lock().await.status.is_some() {
                    finished.push(id.clone());
                } else {
                    active += 1;
                }
            }
        }
        if active >= 16 {
            bail!("Maximum 16 running processes per chat; stop one first");
        }
        if registry.len() >= 256 {
            for id in finished {
                registry.remove(&id);
            }
        }
        if registry.len() >= 1024 {
            bail!("Process history limit reached; restart the agent");
        }
        let mut command = build_shell_command(&params.command, cwd, Some(owner)).await;
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = ShellProcess::spawn(&mut command)?;
        let stdin = child.child.stdin.take();
        let stdout = child.child.stdout.take().context("Missing stdout")?;
        let stderr = child.child.stderr.take().context("Missing stderr")?;
        let process = Arc::new(ManagedProcess {
            owner: owner.to_owned(),
            output: Mutex::new(Output::default()),
            stdin: Mutex::new(stdin),
            cancel: CancellationToken::new(),
            changed: Notify::new(),
        });
        let id = uuid::Uuid::new_v4().to_string();
        registry.insert(id.clone(), Arc::clone(&process));
        let pid = child.child.id();
        let timeout = Duration::from_secs(params.timeout_secs.unwrap_or(3600).clamp(1, 86400));
        tokio::spawn(async move {
            let mut out = tokio::spawn(read_output(stdout, Arc::clone(&process)));
            let mut err = tokio::spawn(read_output(stderr, Arc::clone(&process)));
            let (status, code) = tokio::select! {
                result = child.wait() => match result { Ok(exit) => ("exited".to_owned(),exit.code()), Err(error) => (format!("failed: {error}"),None) },
                _ = process.cancel.cancelled() => { let _ = child.kill().await; ("stopped".to_owned(),None) },
                _ = tokio::time::sleep(timeout) => { let _ = child.kill().await; ("timed_out".to_owned(),None) },
            };
            process.stdin.lock().await.take();
            // A background descendant can keep inherited pipes open after its shell exits.
            let _ = tokio::time::timeout(Duration::from_secs(1), async {
                let _ = tokio::join!(&mut out, &mut err);
            })
            .await;
            out.abort();
            err.abort();
            let mut output = process.output.lock().await;
            output.status = Some(status);
            output.exit_code = code;
            drop(output);
            process.changed.notify_waiters();
        });
        Ok(json!({"process_id":id,"pid":pid,"status":"running","next_offset":0}))
    }

    pub(super) async fn control(
        &self,
        operation: &str,
        params: ProcessParams,
        owner: &str,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let process = self
            .0
            .lock()
            .await
            .get(&params.process_id)
            .cloned()
            .context("Unknown process ID (processes live until agent restart)")?;
        if process.owner != owner {
            bail!("Process does not belong to this chat");
        }
        if operation == "process_write" {
            let mut stdin = process.stdin.lock().await;
            if let Some(data) = params.data {
                if data.len() > 1024 * 1024 {
                    bail!("stdin exceeds 1 MiB");
                }
                let input = stdin.as_mut().context("Process stdin is closed")?;
                tokio::select! { result = input.write_all(data.as_bytes()) => result?, _ = cancel.cancelled() => bail!("Input cancelled"), _ = tokio::time::sleep(Duration::from_secs(10)) => bail!("stdin write timed out") }
                input.flush().await?;
            }
            if params.close_stdin {
                stdin.take();
            }
        }
        if operation == "process_stop" {
            process.cancel.cancel();
        }
        let notified = process.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let offset = params.offset.unwrap_or(0);
        let output = process.output.lock().await;
        let wait = if operation == "process_stop" {
            2000
        } else {
            params.wait_ms.unwrap_or(0).min(30000)
        };
        let should_wait = wait > 0
            && output.status.is_none()
            && (operation == "process_stop" || offset >= output.base + output.bytes.len());
        drop(output);
        if should_wait {
            tokio::select! { _ = &mut notified => {}, _ = tokio::time::sleep(Duration::from_millis(wait)) => {}, _ = cancel.cancelled() => bail!("Wait cancelled") }
        }
        let output = process.output.lock().await;
        let start = offset.saturating_sub(output.base).min(output.bytes.len());
        let end = (start + 64000).min(output.bytes.len());
        Ok(
            json!({"process_id":params.process_id,"status":output.status.as_deref().unwrap_or("running"),"exit_code":output.exit_code,
            "output":String::from_utf8_lossy(&output.bytes[start..end]),"next_offset":output.base+end,"has_more":end<output.bytes.len(),"truncated":offset<output.base}),
        )
    }
}

impl Drop for Processes {
    fn drop(&mut self) {
        for process in self.0.get_mut().values() {
            process.cancel.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn command() -> String {
        "for /f \"delims=\" %i in ('more') do @echo received:%i & ping -n 30 127.0.0.1 > nul".into()
    }

    #[cfg(not(windows))]
    fn command() -> String {
        "IFS= read -r line; echo received:$line; sleep 30".into()
    }

    #[tokio::test]
    async fn starts_process_accepts_stdin_and_stops_it() {
        let _guard = env_lock::lock_env([("GOOSE_SHELL", Some("cmd"))]);
        let processes = Processes::default();
        let started = processes
            .start(
                StartParams {
                    command: command(),
                    timeout_secs: Some(60),
                },
                None,
                "owner",
            )
            .await
            .unwrap();
        let id = started["process_id"].as_str().unwrap().to_owned();

        let written = processes
            .control(
                "process_write",
                ProcessParams {
                    process_id: id.clone(),
                    offset: Some(0),
                    wait_ms: Some(3000),
                    data: Some("hello\n".into()),
                    close_stdin: true,
                },
                "owner",
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(written["output"]
            .as_str()
            .unwrap()
            .contains("received:hello"));

        let error = processes
            .control(
                "process_poll",
                ProcessParams {
                    process_id: id.clone(),
                    offset: None,
                    wait_ms: None,
                    data: None,
                    close_stdin: false,
                },
                "other-chat",
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("does not belong"));

        let stopped = processes
            .control(
                "process_stop",
                ProcessParams {
                    process_id: id,
                    offset: Some(0),
                    wait_ms: None,
                    data: None,
                    close_stdin: false,
                },
                "owner",
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(stopped["status"], "stopped");
    }
}
