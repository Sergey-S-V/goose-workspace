#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod bridge;
mod files;
mod portable;
mod terminal;

fn main() -> anyhow::Result<()> {
    let storage = portable::initialize()?;
    if std::env::args().any(|arg| arg == "--agent") {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?
            .block_on(async {
                goose::acp::server::run(vec!["developer".into(), "todo".into()], false).await
            })?;
        return Ok(());
    }

    let mut context = tauri::generate_context!();
    for window in &mut context.config_mut().app.windows {
        window.data_directory = Some(storage.join("webview"));
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(bridge::AgentBridge::default())
        .manage(files::Workspace::default())
        .manage(terminal::Terminals::default())
        .invoke_handler(tauri::generate_handler![
            portable::storage_info,
            portable::scratch_dir,
            bridge::agent_start,
            bridge::agent_send,
            bridge::agent_stop,
            files::project_open,
            files::files_list,
            files::file_read,
            files::snapshot,
            files::diff_read,
            files::comments_read,
            files::comment_add,
            terminal::terminal_start,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_stop,
            terminal::terminal_history,
        ])
        .build(context)?
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                app.state::<bridge::AgentBridge>().stop();
                app.state::<terminal::Terminals>().stop_all();
            }
        });
    Ok(())
}
