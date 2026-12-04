use anyhow::{Context, Result};
use std::path::PathBuf;

pub fn root() -> Result<PathBuf> {
    Ok(std::env::current_exe()?
        .parent()
        .context("Executable directory is unavailable")?
        .join("workspace-data"))
}

pub fn initialize() -> Result<PathBuf> {
    let root = root()?;
    std::fs::create_dir_all(&root).context("The application folder must be writable")?;
    let probe = root.join(format!(".write-check-{}", uuid::Uuid::new_v4()));
    std::fs::write(&probe, [])?;
    std::fs::remove_file(probe)?;
    let home = root.join("home");
    let locations = [
        ("GOOSE_PATH_ROOT", root.join("goose")),
        ("HOME", home.clone()),
        ("USERPROFILE", home.clone()),
        ("APPDATA", home.join("AppData/Roaming")),
        ("LOCALAPPDATA", home.join("AppData/Local")),
        ("PROGRAMDATA", root.join("system")),
        ("XDG_CONFIG_HOME", home.join(".config")),
        ("XDG_DATA_HOME", home.join(".local/share")),
        ("XDG_STATE_HOME", home.join(".local/state")),
        ("XDG_CACHE_HOME", root.join("cache")),
        ("CODEX_HOME", home.join(".codex")),
        ("TMP", root.join("temp")),
        ("TEMP", root.join("temp")),
        ("TMPDIR", root.join("temp")),
        ("SQLITE_TMPDIR", root.join("temp")),
        ("WEBVIEW2_USER_DATA_FOLDER", root.join("webview")),
    ];
    // This runs before Tauri, Tokio, or Goose can initialize global paths or worker threads.
    for (key, path) in locations {
        std::fs::create_dir_all(&path)?;
        std::env::set_var(key, path);
    }
    std::env::set_var("GOOSE_DISABLE_KEYRING", "1");
    std::env::set_var("POWERSHELL_TELEMETRY_OPTOUT", "1");
    for key in [
        "GOOSE_ADDITIONAL_CONFIG_FILES",
        "GOOSE_PROVIDER",
        "GOOSE_MODEL",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_HOST",
        "ANTHROPIC_BASE_URL",
        "LMSTUDIO_HOST",
        "LMSTUDIO_API_KEY",
    ] {
        std::env::remove_var(key);
    }
    Ok(root)
}

#[tauri::command]
pub fn storage_info() -> Result<String, String> {
    root()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| error.to_string())
}

/// Folder for chats that are not attached to a project.
#[tauri::command]
pub fn scratch_dir() -> Result<String, String> {
    let path = root().map_err(|error| error.to_string())?.join("scratch");
    std::fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}
