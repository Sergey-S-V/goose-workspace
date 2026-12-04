# Goose Workspace MVP

Windows desktop interface built with Tauri 2 and React. The application embeds
its frontend and starts its own executable with `--agent` for the local ACP
backend. No Electron or frontend development server is required by the built exe.

## Run

Open `dist/Goose Workspace Portable/Goose Workspace.exe` in the repository root after building it.
In the app, open a project folder and configure Anthropic, ChatGPT, or LM Studio
under **Подключения**, then create a task.

For third-party API services, choose **Подключения → + Сторонний**. Enter a
connection name, API URL, model ID, and API token, then select OpenAI Chat
Completions or Anthropic Messages as the protocol. Saved connections appear in
the provider selector for new tasks. Leave the token blank when editing to keep
the existing secret. Tokens are stored through the Goose backend secret store
and are not returned to the frontend when loading saved connections.

Each custom connection supports up to 32 named API keys. Use the up/down buttons
to set their priority and save the connection. New tasks use this order: each
request starts with the first key, then tries the next on HTTP 401, 402, 403, or
429. Requests are not replayed after streaming has started. Blank token fields
preserve stored secrets; removing a key and saving deletes its secret.

After building the portable executable, run `node ui/workspace/tests/provider-connections.cjs`
from the repository root to check custom connections against a local mock API.
The check uses isolated settings and dummy tokens; it makes no paid API requests.

## Development

From `ui/`:

```powershell
pnpm --filter goose-workspace start
```

## Build a standalone development executable

From the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File ui/workspace/scripts/build-exe.ps1
```

This produces a development build with embedded assets for quick local use.
It is not a signed release or an installer. Microsoft Edge WebView2 must be
installed on the computer. Git is required for the diff panel.

The first build downloads and compiles Rust dependencies. Subsequent builds reuse
the Cargo cache.

## Portable data

All application data lives in `workspace-data/` beside the executable. This
includes `goose/` (settings, secrets, sessions), `workspace/` (terminal logs,
snapshots and comments), `webview/` (browser profile, local storage and cache),
`home/` and `temp/`. The folder must be writable. There is no fallback to AppData
or the system keyring. The application does not import the original Goose
settings or history. Configure model connections again for this installation.
Move the executable together with `workspace-data/` to keep your data.

Files explicitly edited in a selected project still live in that project.
Windows, WebView2 installation, and external applications can maintain their own
system logs; portable storage does not sandbox those operating-system services.

Existing chats open at their latest messages. Earlier history is available with
**Показать предыдущие сообщения**. Ctrl+K focuses chat search. Use
`node ui/workspace/tests/chat-history.cjs` to check buffered replay and history expansion.

Reasoning and final answers use separate frontend message IDs, including when
the provider assigns both streams the same source ID. Reasoning is shown only
when actually supplied by the provider. While a request is running, the chat
shows its phase, elapsed time, and periods with no new data.

New tasks select low thinking effort when offered by the backend. The composer
allows changing effort while idle and remembers the choice for future tasks.
Provider/model support determines whether this setting affects inference.
Multi-step workspace tasks are instructed to give a brief plan; the built-in
todo extension supplies a plan panel. Simple questions do not require a plan.

The live test accepts `TOKENPLAN_TEST_KEY` through the environment. Set
`TOKENPLAN_TEST_CASE=chat`, `TOKENPLAN_TEST_MODEL=gpt-6-luna`, and
`TOKENPLAN_TEST_EFFORT=low` for a short text/streaming check, or use
`TOKENPLAN_TEST_CASE=tools-user-model` with `TOKENPLAN_TEST_PLAN=1` for a file
workflow and plan check. `WORKSPACE_TEST_EXE` selects the executable to validate.
Live checks consume API credits and use a separate test installation.
