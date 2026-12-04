use anyhow::{bail, Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::Mutex;
use tauri::State;

#[derive(Default)]
pub struct Workspace {
    roots: Mutex<HashSet<PathBuf>>,
    persistence: Mutex<()>,
}

impl Workspace {
    pub fn root(&self, path: &str) -> Result<PathBuf> {
        let root = std::fs::canonicalize(path)?;
        if !self.roots.lock().unwrap().contains(&root) {
            bail!("Open this project first");
        }
        Ok(root)
    }

    fn file(&self, root: &str, path: &str) -> Result<PathBuf> {
        let root = self.root(root)?;
        let file = std::fs::canonicalize(root.join(path))?;
        if !file.starts_with(root) {
            bail!("File is outside this project");
        }
        Ok(file)
    }
}

pub fn data_dir(_app: &tauri::AppHandle) -> Result<PathBuf> {
    let directory = crate::portable::root()?.join("workspace");
    std::fs::create_dir_all(&directory)?;
    Ok(directory)
}

pub fn atomic_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&temporary, serde_json::to_vec(value)?)?;
    std::fs::rename(temporary, path)?;
    Ok(())
}

const SHADOW_EXCLUDES: &str = "node_modules/\ntarget/\ndist/\n.git/\nworkspace-data/\n*.log\n";

fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
}

/// Projects without a Git repository get a private one under the app data
/// directory, so turn and task diffs work in any folder.
fn shadow_repo(root: &Path, app: &tauri::AppHandle) -> Result<Option<PathBuf>> {
    if root.join(".git").exists() {
        return Ok(None);
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&root.to_string_lossy().to_lowercase(), &mut hasher);
    let parent = data_dir(app)?
        .join("repos")
        .join(format!("{:016x}", std::hash::Hasher::finish(&hasher)));
    let repo = parent.join(".git");
    if !repo.exists() {
        std::fs::create_dir_all(&parent)?;
        let mut command = Command::new("git");
        command.arg("init").arg("--quiet").arg(&parent);
        hide_console(&mut command);
        let output = command.output()?;
        if !output.status.success() {
            bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
        }
        std::fs::write(repo.join("info").join("exclude"), SHADOW_EXCLUDES)?;
    }
    Ok(Some(repo))
}

fn git(root: &Path, repo: Option<&Path>, args: &[&str], index: Option<&Path>) -> Result<Output> {
    let mut command = Command::new("git");
    command
        .args(["-c", "core.quotepath=false", "-C"])
        .arg(root)
        .args(args);
    if let Some(repo) = repo {
        command.env("GIT_DIR", repo).env("GIT_WORK_TREE", root);
    }
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    hide_console(&mut command);
    let output = command.output()?;
    if !output.status.success() {
        bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(output)
}

fn capture(root: &Path, app: &tauri::AppHandle) -> Result<String> {
    let index = data_dir(app)?.join(format!("index-{}", uuid::Uuid::new_v4()));
    let repo = shadow_repo(root, app)?;
    let result = (|| {
        git(
            root,
            repo.as_deref(),
            &["read-tree", "--empty"],
            Some(&index),
        )?;
        git(
            root,
            repo.as_deref(),
            &["add", "-A", "--", "."],
            Some(&index),
        )?;
        let tree = git(root, repo.as_deref(), &["write-tree"], Some(&index))?;
        Ok(String::from_utf8(tree.stdout)?.trim().to_string())
    })();
    let _ = std::fs::remove_file(&index);
    let _ = std::fs::remove_file(index.with_extension("lock"));
    result
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: String,
    pub root: String,
    pub tree: String,
    pub label: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub session_id: String,
    pub snapshot_id: String,
    pub path: String,
    pub line: u32,
    pub side: String,
    pub text: String,
}

#[tauri::command]
pub async fn project_open(path: String, state: State<'_, Workspace>) -> Result<String, String> {
    let root = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("Choose a project folder".into());
    }
    state.roots.lock().unwrap().insert(root.clone());
    Ok(root.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn files_list(
    root: String,
    path: String,
    state: State<'_, Workspace>,
) -> Result<Value, String> {
    (|| -> Result<Value> {
        let directory = state.file(&root, &path)?;
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(directory)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                continue;
            }
            entries.push(json!({ "name": name, "directory": kind.is_dir(),
                "path": Path::new(&path).join(entry.file_name()).to_string_lossy() }));
        }
        entries.sort_by_key(|e| {
            (
                !e["directory"].as_bool().unwrap_or(false),
                e["name"].as_str().unwrap_or("").to_lowercase(),
            )
        });
        Ok(json!(entries))
    })()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn file_read(
    root: String,
    path: String,
    state: State<'_, Workspace>,
) -> Result<Value, String> {
    (|| -> Result<Value> {
        let file = state.file(&root, &path)?;
        if std::fs::metadata(&file)?.len() > 32 * 1024 * 1024 {
            bail!("Preview limit is 32 MB");
        }
        let bytes = std::fs::read(&file)?;
        let extension = file
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        let mime = match extension.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "pdf" => "application/pdf",
            "html" | "htm" => "text/html",
            "mp4" => "video/mp4",
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            _ => "text/plain",
        };
        Ok(json!({ "path": path, "mime": mime,
            "text": if mime.starts_with("text/") { std::str::from_utf8(&bytes).ok() } else { None },
            "data": base64::engine::general_purpose::STANDARD.encode(bytes) }))
    })()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn snapshot(
    app: tauri::AppHandle,
    root: String,
    key: String,
    label: String,
    state: State<'_, Workspace>,
) -> Result<Snapshot, String> {
    (|| -> Result<Snapshot> {
        let root = state.root(&root)?;
        let _lock = state.persistence.lock().unwrap();
        let path = data_dir(&app)?.join("snapshots.json");
        let mut snapshots: HashMap<String, Snapshot> = if path.exists() {
            serde_json::from_slice(&std::fs::read(&path)?)?
        } else {
            HashMap::new()
        };
        if let Some(existing) = snapshots.get(&key) {
            if existing.root != root.to_string_lossy() {
                bail!("Snapshot belongs to another project");
            }
            return Ok(existing.clone());
        }
        let snapshot = Snapshot {
            id: uuid::Uuid::new_v4().to_string(),
            root: root.to_string_lossy().into_owned(),
            tree: capture(&root, &app)?,
            label,
        };
        let repo = shadow_repo(&root, &app)?;
        git(
            &root,
            repo.as_deref(),
            &[
                "update-ref",
                &format!("refs/goose-workspace/{}", snapshot.id),
                &snapshot.tree,
            ],
            None,
        )?;
        snapshots.insert(key, snapshot.clone());
        atomic_json(&path, &snapshots)?;
        Ok(snapshot)
    })()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn diff_read(
    app: tauri::AppHandle,
    root: String,
    snapshot_id: String,
    end_snapshot_id: Option<String>,
    state: State<'_, Workspace>,
) -> Result<String, String> {
    (|| -> Result<String> {
        let root = state.root(&root)?;
        let _lock = state.persistence.lock().unwrap();
        let snapshots: HashMap<String, Snapshot> =
            serde_json::from_slice(&std::fs::read(data_dir(&app)?.join("snapshots.json"))?)?;
        let snapshot = snapshots
            .values()
            .find(|s| s.id == snapshot_id)
            .context("Snapshot not found")?;
        if snapshot.root != root.to_string_lossy() {
            bail!("Snapshot belongs to another project");
        }
        let current = if let Some(end_id) = end_snapshot_id {
            let end = snapshots
                .values()
                .find(|s| s.id == end_id)
                .context("End snapshot not found")?;
            if end.root != snapshot.root {
                bail!("Snapshots belong to different projects");
            }
            end.tree.clone()
        } else {
            capture(&root, &app)?
        };
        let repo = shadow_repo(&root, &app)?;
        let output = git(
            &root,
            repo.as_deref(),
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--find-renames",
                "--no-color",
                &snapshot.tree,
                &current,
                "--",
                ".",
            ],
            None,
        )?;
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    })()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn comments_read(
    app: tauri::AppHandle,
    session_id: String,
    state: State<'_, Workspace>,
) -> Result<Vec<Comment>, String> {
    (|| -> Result<Vec<Comment>> {
        let _lock = state.persistence.lock().unwrap();
        let path = data_dir(&app)?.join("comments.json");
        let comments: Vec<Comment> = if path.exists() {
            serde_json::from_slice(&std::fs::read(path)?)?
        } else {
            Vec::new()
        };
        Ok(comments
            .into_iter()
            .filter(|c| c.session_id == session_id)
            .collect())
    })()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn comment_add(
    app: tauri::AppHandle,
    mut comment: Comment,
    state: State<'_, Workspace>,
) -> Result<Comment, String> {
    (|| -> Result<Comment> {
        if comment.text.trim().is_empty() {
            bail!("Comment is empty");
        }
        let _lock = state.persistence.lock().unwrap();
        let path = data_dir(&app)?.join("comments.json");
        let mut comments: Vec<Comment> = if path.exists() {
            serde_json::from_slice(&std::fs::read(&path)?)?
        } else {
            Vec::new()
        };
        comment.id = uuid::Uuid::new_v4().to_string();
        comments.push(comment.clone());
        atomic_json(&path, &comments)?;
        Ok(comment)
    })()
    .map_err(|e| e.to_string())
}
