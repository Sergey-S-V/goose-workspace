use crate::agents::extension::PlatformExtensionContext;
use crate::agents::final_output_tool::FinalOutputTool;
use crate::agents::mcp_client::{Error, McpClientTrait};
use crate::agents::state_machine::DELEGATED_META_KEY;
use crate::agents::tool_execution::ToolCallContext;
use crate::config::paths::Paths;
use crate::config::{resolve_extensions_for_new_session, Config, GooseMode};
use crate::conversation::message::Message;
use crate::providers;
use crate::session::extension_data::{EnabledExtensionsState, ExtensionData, ExtensionState};
use crate::session::{Session, SessionType};
use crate::sources::parse_frontmatter;
use crate::utils::safe_truncate;
use anyhow::Result;
use async_trait::async_trait;
use goose_sdk_types::custom_requests::{SourceEntry, SourceType};
use rmcp::model::{
    CallToolResult, ContentBlock, Implementation, InitializeResult, JsonObject, ListToolsResult,
    MetaObject, ServerCapabilities, Tool,
};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tracing::warn;

#[derive(Debug, Default, Deserialize, schemars::JsonSchema)]
struct CoordinationParams {
    agent_id: Option<String>,
    message: Option<String>,
    wait_ms: Option<u64>,
}

#[derive(Default)]
struct DelegateTask {
    instructions: Option<String>,
    prompt: Option<String>,
    extensions: Option<Vec<crate::config::ExtensionConfig>>,
    settings: Option<DelegateSettings>,
}

struct DelegateSettings {
    goose_provider: Option<String>,
    goose_model: Option<String>,
    temperature: Option<f32>,
    max_turns: Option<usize>,
}

pub static EXTENSION_NAME: &str = "summon";

const SUBAGENT_DESCRIPTION_BUDGET: usize = 160;

fn kind_plural(kind: SourceType) -> &'static str {
    match kind {
        SourceType::Agent => "Agents",
        _ => "Other",
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct DelegateParams {
    pub instructions: Option<String>,
    pub source: Option<String>,
    pub parameters: Option<HashMap<String, serde_json::Value>>,
    pub extensions: Option<Vec<String>>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub temperature: Option<f32>,
    pub max_turns: Option<usize>,
    pub context: Option<String>,
    pub working_dir: Option<String>,
    pub resume: Option<String>,
}

const DEFAULT_RESUME_INSTRUCTIONS: &str = "Continue the task from where you left off.";

struct SubagentConfig {
    provider_name: String,
    model_config: goose_providers::model::ModelConfig,
    extensions: Vec<crate::config::ExtensionConfig>,
    working_dir: PathBuf,
    max_turns: usize,
}

#[derive(Debug, Deserialize)]
struct AgentMetadata {
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

fn parse_agent_content(content: &str, path: &Path) -> Option<SourceEntry> {
    let (metadata, body): (AgentMetadata, String) = match parse_frontmatter(content) {
        Ok(Some(parsed)) => parsed,
        Ok(None) => return None,
        Err(e) => {
            // Missing fields means this file has valid YAML but isn't an agent — skip silently.
            // Only warn on actual YAML syntax errors.
            if e.to_string().contains("missing field") {
                return None;
            }
            warn!("Failed to parse agent file {}: {}", path.display(), e);
            return None;
        }
    };

    let description = metadata.description.unwrap_or_else(|| {
        let model_info = metadata
            .model
            .as_ref()
            .map(|m| format!(" ({})", m))
            .unwrap_or_default();
        format!("Agent{}", model_info)
    });

    let mut properties = std::collections::HashMap::new();
    if let Some(model) = metadata.model {
        properties.insert("model".to_string(), serde_json::Value::String(model));
    }

    Some(SourceEntry {
        source_type: SourceType::Agent,
        name: metadata.name,
        description,
        content: body,
        path: path.to_string_lossy().into_owned(),
        global: false,
        writable: true,
        supporting_files: Vec::new(),
        properties,
    })
}

fn scan_agents_from_dir(
    dir: &Path,
    sources: &mut Vec<SourceEntry>,
    seen: &mut std::collections::HashSet<String>,
) {
    let Ok(source_dir) = dir.canonicalize() else {
        return;
    };
    let entries = match std::fs::read_dir(&source_dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let path = source_dir.join(&file_name);

        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if ext != "md" {
            continue;
        }

        let content = match crate::skills::read_source_file(&source_dir, Path::new(&file_name)) {
            Ok(c) => c,
            Err(e) => {
                warn!("Failed to read agent file {}: {}", path.display(), e);
                continue;
            }
        };

        if let Some(source) = parse_agent_content(&content, &path) {
            if !seen.contains(&source.name) {
                seen.insert(source.name.clone());
                sources.push(source);
            }
        }
    }
}

pub fn discover_filesystem_sources(working_dir: &Path) -> Vec<SourceEntry> {
    let mut sources = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for directory in [
        working_dir.join(".goose/agents"),
        working_dir.join(".claude/agents"),
        working_dir.join(".agents/agents"),
    ] {
        scan_agents_from_dir(&directory, &mut sources, &mut seen);
    }
    let mut global = vec![Paths::config_dir().join("agents")];
    if let Some(home) = dirs::home_dir() {
        global.extend([
            home.join(".goose/agents"),
            home.join(".agents/agents"),
            home.join(".claude/agents"),
        ]);
    }
    for directory in global {
        scan_agents_from_dir(&directory, &mut sources, &mut seen);
    }
    sources
}

fn delegated_result(text: String, subagent_id: &str) -> CallToolResult {
    let mut meta = MetaObject::new();
    meta.0.insert(
        "subagent_session_id".to_string(),
        serde_json::Value::String(subagent_id.to_string()),
    );
    meta.0.insert(
        DELEGATED_META_KEY.to_string(),
        serde_json::Value::Bool(true),
    );
    CallToolResult::success(vec![ContentBlock::text(text)]).with_meta(Some(meta))
}

fn build_instructions_with_context(context: &str, instructions: &str) -> String {
    let mut result = format!("# Reference Context\n\n{}", context);
    if !instructions.is_empty() {
        result.push_str(&format!("\n\n# Task Instructions\n\n{}", instructions));
    }
    result
}

fn build_subagent_instructions(sources: &[SourceEntry]) -> String {
    if sources.is_empty() {
        return String::new();
    }

    let names = sources
        .iter()
        .map(|s| s.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");

    let mut out = String::new();
    out.push_str(
        "\n\nThe following named subagents are available in this session and \
         can be invoked through the `delegate` tool (run as a subagent) or \
         the `load` tool (read their instructions into your own context):\n",
    );

    let mut current_kind: Option<SourceType> = None;
    for s in sources {
        if current_kind != Some(s.source_type) {
            out.push_str(&format!("\n{}:", kind_plural(s.source_type)));
            current_kind = Some(s.source_type);
        }
        out.push_str(&format!(
            "\n• {} — {}",
            s.name,
            safe_truncate(&s.description, SUBAGENT_DESCRIPTION_BUDGET)
        ));
    }

    out.push_str(&format!(
        "\n\nWhen to call a subagent (one of [{names}]):\n\
         • `@<name>` in the user's message — always call that subagent.\n\
         • The user mentions a subagent by name without `@` — infer from \
         context whether they want it invoked, and if so, call it.\n\
         • The user's request strongly matches a subagent's description — \
         call it.\n\n\
         Calling a subagent normally means `delegate(source: \"<name>\", \
         instructions: ...)`, which runs it as an isolated subagent and \
         returns its result. Use `load(source: \"<name>\")` instead if you \
         only want to read the subagent's instructions into your own \
         context.",
    ));

    out
}

pub struct SummonClient {
    info: InitializeResult,
    context: PlatformExtensionContext,
    source_cache: Mutex<Option<CachedSources>>,
}

type CachedSources = (Instant, PathBuf, Vec<SourceEntry>);

impl SummonClient {
    pub fn new(context: PlatformExtensionContext) -> Result<Self> {
        let info = InitializeResult::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(EXTENSION_NAME, "1.0.0").with_title("Summon"));

        Ok(Self {
            info,
            context,
            source_cache: Mutex::new(None),
        })
    }

    async fn create_subagent_session(
        &self,
        working_dir: &Path,
        parent_session_id: &str,
        name: String,
    ) -> Result<crate::session::Session, String> {
        let goose_mode = if parent_session_id.is_empty() {
            GooseMode::Auto
        } else {
            self.context
                .session_manager
                .get_session(parent_session_id, false)
                .await
                .map_err(|e| format!("Failed to read the parent session: {}", e))?
                .goose_mode
        };
        let session = self
            .context
            .session_manager
            .create_session(
                working_dir.to_path_buf(),
                name,
                SessionType::SubAgent,
                goose_mode,
            )
            .await
            .map_err(|e| format!("Failed to create subagent session: {}", e))?;

        if !parent_session_id.is_empty() {
            self.context
                .session_manager
                .update(&session.id)
                .parent_session_id(Some(parent_session_id.to_string()))
                .apply()
                .await
                .map_err(|e| format!("Failed to link subagent to parent session: {}", e))?;
        }

        Ok(session)
    }

    fn create_load_tool(&self) -> Tool {
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "description": "Name of the source to load. If omitted, lists all available sources."
                }
            }
        });

        Tool::new(
            "load",
            "Load knowledge into your current context or discover available sources.\n\n\
             Call with no arguments to list all available sources (agents).\n\
             Call with a source name to load its content into your context.\n\n\
             Examples:\n\
             - load() → Lists available sources\n\
             - load(source: \"deploy\") → Loads the deploy agent"
                .to_string(),
            schema.as_object().unwrap().clone(),
        )
    }

    fn create_delegate_tool(&self) -> Tool {
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "instructions": {
                    "type": "string",
                    "description": "Task instructions. Required for ad-hoc tasks. With `resume`, an optional message for the subagent."
                },
                "source": {
                    "type": "string",
                    "description": "Name of a agent to run."
                },
                "parameters": {
                    "type": "object",
                    "additionalProperties": true,
                    "description": "Parameters for the source (only valid with source)."
                },
                "extensions": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Restrict extensions by name. Omit to use the parent's extensions, or inherit the parent's if none are declared. Empty array for none."
                },
                "provider": {
                    "type": "string",
                    "description": "Override LLM provider."
                },
                "model": {
                    "type": "string",
                    "description": "Override model."
                },
                "temperature": {
                    "type": "number",
                    "description": "Override temperature."
                },
                "max_turns": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Maximum turns for this delegate. Overrides GOOSE_SUBAGENT_MAX_TURNS."
                },
                "context": {
                    "type": "string",
                    "description": "Reference context to inject into the delegate's system prompt. Use for background information, file contents, or constraints the delegate needs but that aren't part of the task instructions."
                },
                "working_dir": {
                    "type": "string",
                    "description": "Working directory for the delegate. Must be within the parent session's working directory. Defaults to the parent's working directory."
                },
                "resume": {
                    "type": "string",
                    "description": "Subagent ID of a failed or cancelled delegate to continue. Only `instructions` can be combined with it."
                }
            }
        });

        Tool::new(
            "delegate",
            "Delegate a task to a subagent that runs independently with its own context.\n\n\
             Modes:\n\
             1. Ad-hoc: Provide `instructions` for a custom task\n\
             2. Source-based: Provide `source` name to run a named agent\n\
             3. Combined: Pair a source with a task (e.g., source: \"deploy\", instructions: \"deploy to staging\")\n\
             4. Resume: Provide `resume` with the subagent ID of a failed or cancelled delegate to continue it instead of starting over. If the user says to continue after a stop, resume the ones from the latest stop unless they name others. Completed delegates cannot be resumed.\n\n\
             Effective Delegation:\n\
             - Delegates know only instructions + source content\n\
             - Delegates cannot coordinate. Same-file work = conflicts.\n\
             - You get a delegate's result back once it finishes.\n\n\
             Research (read-only): delegates explore and report back.\n\
             Work (writes): partition files strictly - no two delegates touch the same file."
                .to_string(),
            schema.as_object().unwrap().clone(),
        )
    }

    fn working_dir(&self, ctx: &ToolCallContext) -> PathBuf {
        ctx.working_dir
            .clone()
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
    }

    async fn get_sources(&self, _session_id: &str, working_dir: &Path) -> Vec<SourceEntry> {
        let fs_sources = self.get_filesystem_sources(working_dir).await;

        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut sources: Vec<SourceEntry> = Vec::new();

        for source in fs_sources {
            if !seen.contains(&source.name) {
                seen.insert(source.name.clone());
                sources.push(source);
            }
        }

        sources.sort_by(|a, b| (&a.source_type, &a.name).cmp(&(&b.source_type, &b.name)));
        sources
    }

    async fn get_filesystem_sources(&self, working_dir: &Path) -> Vec<SourceEntry> {
        let mut cache = self.source_cache.lock().await;
        if let Some((cached_at, cached_dir, sources)) = cache.as_ref() {
            if cached_dir == working_dir && cached_at.elapsed() < Duration::from_secs(60) {
                return sources.clone();
            }
        }
        let sources = self.discover_filesystem_sources(working_dir);
        *cache = Some((Instant::now(), working_dir.to_path_buf(), sources.clone()));
        sources
    }

    async fn resolve_source(
        &self,
        session_id: &str,
        name: &str,
        working_dir: &Path,
    ) -> Result<Option<SourceEntry>, String> {
        let sources = self.get_sources(session_id, working_dir).await;

        Ok(sources.iter().find(|s| s.name == name).cloned())
    }

    fn discover_filesystem_sources(&self, working_dir: &Path) -> Vec<SourceEntry> {
        discover_filesystem_sources(working_dir)
    }

    async fn handle_load(
        &self,
        session_id: &str,
        working_dir: &Path,
        arguments: Option<JsonObject>,
    ) -> Result<CallToolResult, String> {
        let source_name = arguments
            .as_ref()
            .and_then(|args| args.get("source"))
            .and_then(|v| v.as_str());

        if source_name.is_none() {
            return self
                .handle_load_discovery(session_id, working_dir)
                .await
                .map(CallToolResult::success);
        }

        let name = source_name.unwrap();

        self.handle_load_source(session_id, name, working_dir)
            .await
            .map(CallToolResult::success)
    }

    async fn handle_load_discovery(
        &self,
        session_id: &str,
        working_dir: &Path,
    ) -> Result<Vec<ContentBlock>, String> {
        {
            let mut cache = self.source_cache.lock().await;
            *cache = None;
        }

        let sources = self.get_sources(session_id, working_dir).await;

        if sources.is_empty() {
            return Ok(vec![ContentBlock::text(
                "No sources available for load/delegate.\n\n\
                 Sources are discovered from:\n\
                 • .agents/agents/ (project-level)\n\
                 • ~/.agents/agents/ (global)\n\
                 • Global agent directories",
            )]);
        }

        let mut output = String::from("Available sources for load/delegate:\n");

        for kind in [SourceType::Agent] {
            let kind_sources: Vec<_> = sources.iter().filter(|s| s.source_type == kind).collect();
            if !kind_sources.is_empty() {
                output.push_str(&format!("\n{}:\n", kind_plural(kind)));
                for source in kind_sources {
                    output.push_str(&format!(
                        "• {} - {}\n",
                        source.name,
                        safe_truncate(&source.description, SUBAGENT_DESCRIPTION_BUDGET)
                    ));
                }
            }
        }

        output.push_str("\nUse load(source: \"name\") to load into context.\n");
        output.push_str("Use delegate(source: \"name\") to run as subagent.");

        Ok(vec![ContentBlock::text(output)])
    }

    async fn handle_load_source(
        &self,
        session_id: &str,
        name: &str,
        working_dir: &Path,
    ) -> Result<Vec<ContentBlock>, String> {
        let source = self.resolve_source(session_id, name, working_dir).await?;

        match source {
            Some(source) => {
                let content = source.to_load_text();

                let output = format!(
                    "# Loaded: {} ({})\n\n{}\n\n---\nThis knowledge is now available in your context.",
                    source.name, source.source_type, content
                );

                Ok(vec![ContentBlock::text(output)])
            }
            None => {
                let sources = self.get_sources(session_id, working_dir).await;

                let suggestions: Vec<&str> = sources
                    .iter()
                    .filter(|s| {
                        s.name.to_lowercase().contains(&name.to_lowercase())
                            || name.to_lowercase().contains(&s.name.to_lowercase())
                    })
                    .take(3)
                    .map(|s| s.name.as_str())
                    .collect();

                let error_msg = if suggestions.is_empty() {
                    format!(
                        "Source '{}' not found. Use load() to see available sources.",
                        name
                    )
                } else {
                    format!(
                        "Source '{}' not found. Did you mean: {}?",
                        name,
                        suggestions.join(", ")
                    )
                };

                Err(error_msg)
            }
        }
    }

    async fn handle_delegate(
        &self,
        session_id: &str,
        working_dir: &Path,
        arguments: Option<JsonObject>,
    ) -> Result<CallToolResult, String> {
        let params: DelegateParams = arguments
            .map(|args| serde_json::from_value(serde_json::Value::Object(args)))
            .transpose()
            .map_err(|e| format!("Invalid parameters: {}", e))?
            .unwrap_or_default();

        match params.resume {
            Some(_) => self.validate_resume_params(&params)?,
            None => self.validate_delegate_params(&params)?,
        }

        let mut session = self
            .context
            .session_manager
            .get_session(session_id, false)
            .await
            .map_err(|e| format!("Failed to get session: {}", e))?;
        session.working_dir = working_dir.to_path_buf();

        if session.session_type == SessionType::SubAgent {
            return Err("Delegated tasks cannot spawn further delegations".to_string());
        }

        if let Some(subagent_id) = &params.resume {
            return self
                .resume_subagent(subagent_id, params.instructions, &session.id)
                .await;
        }
        self.create_subagent(params, &session).await
    }

    async fn resume_subagent(
        &self,
        subagent_id: &str,
        instructions: Option<String>,
        parent_id: &str,
    ) -> Result<CallToolResult, String> {
        let session_manager = &self.context.session_manager;
        let subagent = session_manager
            .get_session(subagent_id, true)
            .await
            .map_err(|e| format!("Failed to load subagent {subagent_id}: {e}"))?;
        if subagent.session_type != SessionType::SubAgent
            || subagent.parent_session_id.as_deref() != Some(parent_id)
        {
            return Err(format!(
                "Subagent {subagent_id} does not belong to this session"
            ));
        }
        if subagent
            .conversation
            .as_ref()
            .and_then(|conversation| FinalOutputTool::successful_output(conversation.messages()))
            .is_some()
        {
            return Err(format!("Subagent {subagent_id} already completed"));
        }

        let instructions = instructions.unwrap_or_else(|| DEFAULT_RESUME_INSTRUCTIONS.to_string());
        session_manager
            .add_message(subagent_id, &Message::user().with_text(instructions))
            .await
            .map_err(|e| format!("Failed to save the resume instructions: {e}"))?;

        Ok(delegated_result(
            format!("Resumed subagent {subagent_id}"),
            subagent_id,
        ))
    }

    async fn create_subagent(
        &self,
        params: DelegateParams,
        parent: &Session,
    ) -> Result<CallToolResult, String> {
        let mut task = self
            .build_delegate_task(&params, &parent.id, &parent.working_dir)
            .await?;
        let subagent_config = self
            .resolve_subagent_config(&params, &task, parent)
            .await
            .map_err(|e| format!("Failed to resolve subagent config: {e}"))?;
        crate::providers::get_from_registry(&subagent_config.provider_name)
            .await
            .map_err(|_| {
                format!(
                    "Provider '{}' cannot be reconstructed for a subagent",
                    subagent_config.provider_name
                )
            })?;

        let max_turns = subagent_config.max_turns;
        task.settings
            .get_or_insert(DelegateSettings {
                goose_provider: None,
                goose_model: None,
                temperature: None,
                max_turns: None,
            })
            .max_turns = Some(max_turns);
        let mut extension_data = ExtensionData::default();
        EnabledExtensionsState::new(subagent_config.extensions)
            .to_extension_data(&mut extension_data)
            .map_err(|e| format!("Failed to save delegate extensions: {e}"))?;

        extension_data.set_extension_state(
            "subagent",
            "v1",
            serde_json::json!({
                "max_turns": max_turns, "instructions": task.instructions,
            }),
        );
        let child = self
            .create_subagent_session(
                &subagent_config.working_dir,
                &parent.id,
                "Delegated task".to_string(),
            )
            .await?;
        let task = task.prompt.clone().unwrap_or_else(|| "Begin.".to_string());
        self.context
            .session_manager
            .update(&child.id)
            .provider_name(&subagent_config.provider_name)
            .model_config(subagent_config.model_config)
            .extension_data(extension_data)
            .apply()
            .await
            .map_err(|e| format!("Failed to save delegate configuration: {e}"))?;

        self.context
            .session_manager
            .add_message(
                &child.id,
                &Message::user().with_text(format!("Subagent ID: {}\n\n{task}", child.id)),
            )
            .await
            .map_err(|e| format!("Failed to save delegate task: {e}"))?;

        Ok(delegated_result(
            format!("Delegated to subagent {}", child.id),
            &child.id,
        ))
    }

    fn validate_resume_params(&self, params: &DelegateParams) -> Result<(), String> {
        let conflicting: Vec<&str> = [
            ("source", params.source.is_some()),
            ("parameters", params.parameters.is_some()),
            ("extensions", params.extensions.is_some()),
            ("provider", params.provider.is_some()),
            ("model", params.model.is_some()),
            ("temperature", params.temperature.is_some()),
            ("context", params.context.is_some()),
            ("working_dir", params.working_dir.is_some()),
            ("max_turns", params.max_turns.is_some()),
        ]
        .into_iter()
        .filter_map(|(name, set)| set.then_some(name))
        .collect();
        if !conflicting.is_empty() {
            return Err(format!(
                "'resume' only accepts 'instructions'; remove {}",
                conflicting.join(", ")
            ));
        }

        Ok(())
    }

    fn validate_delegate_params(&self, params: &DelegateParams) -> Result<(), String> {
        if params.instructions.is_none() && params.source.is_none() {
            return Err("Must provide 'instructions' or 'source' (or both)".to_string());
        }

        if params.parameters.is_some() && params.source.is_none() {
            return Err("'parameters' can only be used with 'source'".to_string());
        }

        if let Some(max) = params.max_turns {
            if max < 1 {
                return Err("'max_turns' must be at least 1".to_string());
            }
        }

        Ok(())
    }

    async fn build_delegate_task(
        &self,
        params: &DelegateParams,
        session_id: &str,
        working_dir: &Path,
    ) -> Result<DelegateTask, String> {
        let source = if let Some(name) = &params.source {
            Some(
                self.resolve_source(session_id, name, working_dir)
                    .await?
                    .ok_or_else(|| format!("Agent '{name}' not found"))?,
            )
        } else {
            None
        };
        let instructions = source
            .as_ref()
            .map(|source| source.content.clone())
            .unwrap_or_default();
        let instructions = if let Some(context) = &params.context {
            build_instructions_with_context(context, &instructions)
        } else {
            instructions
        };
        let model = source
            .as_ref()
            .and_then(|source| source.properties.get("model"))
            .and_then(|model| model.as_str())
            .map(str::to_string);
        Ok(DelegateTask {
            instructions: Some(instructions),
            prompt: params
                .instructions
                .clone()
                .or_else(|| source.map(|source| source.content)),
            extensions: None,
            settings: Some(DelegateSettings {
                goose_provider: None,
                goose_model: model,
                temperature: None,
                max_turns: params.max_turns,
            }),
        })
    }

    async fn resolve_subagent_config(
        &self,
        params: &DelegateParams,
        task: &DelegateTask,
        session: &Session,
    ) -> Result<SubagentConfig> {
        let mut extensions = resolve_extensions_for_new_session(
            task.extensions.as_deref(),
            Some(EnabledExtensionsState::extensions_or_default(
                Some(&session.extension_data),
                Config::global(),
            )),
        );

        if let Some(filter) = &params.extensions {
            if filter.is_empty() {
                extensions = Vec::new();
            } else {
                let available_names: Vec<String> =
                    extensions.iter().map(|ext| ext.name()).collect();
                extensions.retain(|ext| filter.contains(&ext.name()));
                let unmatched: Vec<&str> = filter
                    .iter()
                    .filter(|name| !available_names.iter().any(|n| n == *name))
                    .map(String::as_str)
                    .collect();
                if !unmatched.is_empty() {
                    warn!(
                        "Delegate requested extensions not available: {:?}. Available: {:?}",
                        unmatched, available_names
                    );
                }
            }
        }

        let (provider_name, model_config) =
            self.resolve_provider_config(params, task, session).await?;

        let max_turns = Self::resolve_max_turns(params, task, Config::global());

        if max_turns == 0 || max_turns > u32::MAX as usize {
            anyhow::bail!(
                "max_turns must be between 1 and {} (got {})",
                u32::MAX,
                max_turns
            );
        }

        let effective_working_dir = match &params.working_dir {
            Some(dir) => resolve_working_dir(&session.working_dir, dir)?,
            None => session.working_dir.clone(),
        };

        Ok(SubagentConfig {
            provider_name,
            model_config: model_config.with_cache_ttl_clamped(),
            extensions,
            working_dir: effective_working_dir,
            max_turns,
        })
    }

    fn resolve_model_config(
        &self,
        params: &DelegateParams,
        task: &DelegateTask,
        session: &crate::session::Session,
        provider_name: &str,
        provider_default_model: Option<&str>,
    ) -> Result<goose_providers::model::ModelConfig, anyhow::Error> {
        let env_model = std::env::var("GOOSE_SUBAGENT_MODEL").ok();
        let env_provider = std::env::var("GOOSE_SUBAGENT_PROVIDER").ok();
        let task_settings = task.settings.as_ref();
        let configured = Config::global().all_values().ok();
        let configured_provider = configured
            .as_ref()
            .and_then(|values| values.get("GOOSE_SUBAGENT_PROVIDER"))
            .and_then(serde_json::Value::as_str);
        let configured_model = configured
            .as_ref()
            .and_then(|values| values.get("GOOSE_SUBAGENT_MODEL"))
            .and_then(serde_json::Value::as_str);
        let matches_provider =
            |candidate: Option<&str>| candidate.is_none() || candidate == Some(provider_name);
        let model = task_settings
            .and_then(|settings| settings.goose_model.clone())
            .filter(|_| {
                matches_provider(
                    task_settings.and_then(|settings| settings.goose_provider.as_deref()),
                )
            })
            .or_else(|| {
                env_model
                    .clone()
                    .filter(|_| matches_provider(env_provider.as_deref()))
            })
            .or_else(|| {
                params
                    .model
                    .clone()
                    .filter(|_| matches_provider(params.provider.as_deref()))
            })
            .or_else(|| {
                configured_model
                    .filter(|_| matches_provider(configured_provider))
                    .map(str::to_string)
            })
            .or_else(|| {
                session
                    .model_config
                    .as_ref()
                    .filter(|_| matches_provider(session.provider_name.as_deref()))
                    .map(|config| config.model_name.clone())
            })
            .or_else(|| {
                provider_default_model
                    .filter(|model| !model.is_empty())
                    .map(str::to_string)
            })
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "No model configured for provider '{}'; set GOOSE_SUBAGENT_MODEL",
                    provider_name
                )
            })?;

        let parent = session.model_config.as_ref();
        let mut model_config = if parent.is_some_and(|config| {
            matches_provider(session.provider_name.as_deref()) && config.model_name == model
        }) {
            parent.unwrap().clone()
        } else {
            let mut cfg = crate::model_config::model_config_from_user_config_with_session_settings(
                provider_name,
                &model,
                parent,
                None,
                None,
            )?;
            if let Some(parent) = parent {
                cfg.toolshim = parent.toolshim;
                cfg.toolshim_model = parent.toolshim_model.clone();
                cfg.temperature = cfg.temperature.or(parent.temperature);
            }
            cfg
        };

        if let Some(temp) = params.temperature {
            model_config = model_config.with_temperature(Some(temp));
        } else if let Some(temp) = task.settings.as_ref().and_then(|s| s.temperature) {
            model_config = model_config.with_temperature(Some(temp));
        }

        Ok(model_config)
    }

    async fn resolve_provider_config(
        &self,
        params: &DelegateParams,
        task: &DelegateTask,
        session: &crate::session::Session,
    ) -> Result<(String, goose_providers::model::ModelConfig)> {
        let env_provider = std::env::var("GOOSE_SUBAGENT_PROVIDER").ok();
        let provider_name = task
            .settings
            .as_ref()
            .and_then(|s| s.goose_provider.clone())
            .or_else(|| env_provider.clone())
            .or_else(|| params.provider.clone())
            .or_else(|| {
                Config::global()
                    .get_param::<String>("GOOSE_SUBAGENT_PROVIDER")
                    .ok()
            })
            .or_else(|| session.provider_name.clone())
            .ok_or_else(|| anyhow::anyhow!("No provider configured"))?;

        let provider_entry = providers::get_from_registry(&provider_name).await;
        let provider_default_model = provider_entry
            .as_ref()
            .ok()
            .map(|entry| entry.metadata().default_model.as_str());
        let model_config = self.resolve_model_config(
            params,
            task,
            session,
            &provider_name,
            provider_default_model,
        )?;
        Ok((provider_name, model_config))
    }

    fn resolve_max_turns(params: &DelegateParams, task: &DelegateTask, config: &Config) -> usize {
        params
            .max_turns
            .or_else(|| task.settings.as_ref().and_then(|s| s.max_turns))
            .or_else(|| config.get_param::<usize>("GOOSE_SUBAGENT_MAX_TURNS").ok())
            .unwrap_or_else(|| config.default_max_turns() as usize)
    }
}

#[async_trait]
impl McpClientTrait for SummonClient {
    async fn list_tools(
        &self,
        session_id: &str,
        _next_cursor: Option<String>,
        _cancellation_token: CancellationToken,
    ) -> Result<ListToolsResult, Error> {
        let is_subagent = self
            .context
            .session_manager
            .get_session(session_id, false)
            .await
            .map(|s| s.session_type == SessionType::SubAgent)
            .unwrap_or(false);

        let mut tools = vec![self.create_load_tool()];

        if !is_subagent {
            tools.push(self.create_delegate_tool());
            let mut spawn = self.create_delegate_tool();
            spawn.name = "spawn_agent".into();
            spawn.description = Some("Start a background subagent and immediately return agent_id. Use instructions/source and optional provider/model/context as in delegate; resume is not supported here. Use list_agents/wait_agent to collect results, send_message to steer a running agent or resume a stopped/failed one, interrupt_agent to stop. Completed agents cannot be resumed. Permissions/clarifications pause background work as needs_input; inspect the child chat. Runtime status resets on application restart; child conversations remain saved. Partition file ownership between agents.".into());
            tools.push(spawn);
            for (name, description) in [
                ("list_agents", "List background agents spawned by this chat, with status and result."),
                ("wait_agent", "Wait up to wait_ms (maximum 30000) for a background agent; return current status/result. Requires agent_id."),
                ("send_message", "Queue message for a running background agent at the next safe turn boundary, or resume a stopped/failed agent. Requires agent_id and message. Completed agents cannot be resumed."),
                ("interrupt_agent", "Cancel a background agent and its running work. Requires agent_id. Poll/wait until stopped before editing its files."),
            ] {
                let schema = serde_json::to_value(schemars::schema_for!(CoordinationParams)).unwrap().as_object().unwrap().clone();
                tools.push(Tool::new(name.to_owned(),description.to_owned(),schema));
            }
        }

        Ok(ListToolsResult {
            tools,
            next_cursor: None,
            meta: None,
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        ctx: &ToolCallContext,
        name: &str,
        arguments: Option<JsonObject>,
        cancellation_token: CancellationToken,
    ) -> Result<CallToolResult, Error> {
        let session_id = &ctx.session_id;
        let working_dir = self.working_dir(ctx);
        match name {
            "spawn_agent" => {
                let result = async {
                    crate::agents::coordination::host(session_id)
                        .map_err(|error| error.to_string())?;
                    let params: DelegateParams = serde_json::from_value(serde_json::Value::Object(
                        arguments.unwrap_or_default(),
                    ))
                    .map_err(|error| error.to_string())?;
                    if params.resume.is_some() {
                        return Err(
                            "Use send_message to resume a stopped background agent".to_owned()
                        );
                    }
                    self.validate_delegate_params(&params)?;
                    let mut parent = self
                        .context
                        .session_manager
                        .get_session(session_id, false)
                        .await
                        .map_err(|error| error.to_string())?;
                    if parent.session_type == SessionType::SubAgent {
                        return Err("Subagents cannot spawn further agents".to_owned());
                    }
                    parent.working_dir = working_dir;
                    let created = self.create_subagent(params, &parent).await?;
                    let id = created
                        .meta
                        .as_ref()
                        .and_then(|meta| meta.0.get("subagent_session_id"))
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| "Missing child session ID".to_owned())?;
                    let child = self
                        .context
                        .session_manager
                        .get_session(id, true)
                        .await
                        .map_err(|error| error.to_string())?;
                    let value = crate::agents::coordination::start(session_id, child)
                        .await
                        .map_err(|error| error.to_string())?;
                    let mut result =
                        CallToolResult::success(vec![ContentBlock::text(value.to_string())]);
                    result.meta = Some(MetaObject(serde_json::Map::from_iter([(
                        "subagent_session_id".to_owned(),
                        serde_json::Value::String(id.to_owned()),
                    )])));
                    Ok(result)
                }
                .await;
                Ok(result.unwrap_or_else(|error: String| {
                    CallToolResult::error(vec![ContentBlock::text(error)])
                }))
            }
            "list_agents" | "wait_agent" | "send_message" | "interrupt_agent" => {
                let result = async {
                    let parent = self
                        .context
                        .session_manager
                        .get_session(session_id, false)
                        .await?;
                    if parent.session_type == SessionType::SubAgent {
                        anyhow::bail!("Subagents cannot control other agents");
                    }
                    let params: CoordinationParams = serde_json::from_value(
                        serde_json::Value::Object(arguments.unwrap_or_default()),
                    )?;
                    crate::agents::coordination::control(
                        &self.context.session_manager,
                        session_id,
                        name,
                        params.agent_id.as_deref(),
                        params.message.as_deref(),
                        params.wait_ms.unwrap_or(1000),
                        cancellation_token,
                    )
                    .await
                }
                .await;
                Ok(match result {
                    Ok(value) => {
                        CallToolResult::success(vec![ContentBlock::text(value.to_string())])
                    }
                    Err(error) => {
                        CallToolResult::error(vec![ContentBlock::text(format!("{error}"))])
                    }
                })
            }
            "load" => match self.handle_load(session_id, &working_dir, arguments).await {
                Ok(result) => Ok(result),
                Err(error) => Ok(CallToolResult::error(vec![ContentBlock::text(format!(
                    "Error: {}",
                    error
                ))])),
            },
            "delegate" => {
                match self
                    .handle_delegate(session_id, &working_dir, arguments)
                    .await
                {
                    Ok(result) => Ok(result),
                    Err(error) => Ok(CallToolResult::error(vec![ContentBlock::text(format!(
                        "Error: {}",
                        error
                    ))])),
                }
            }
            _ => Ok(CallToolResult::error(vec![ContentBlock::text(format!(
                "Error: Unknown tool: {}",
                name
            ))])),
        }
    }

    fn get_info(&self) -> Option<&InitializeResult> {
        Some(&self.info)
    }

    async fn get_instructions(&self, session_id: &str, working_dir: &Path) -> Option<String> {
        let sources = self.get_sources(session_id, working_dir).await;
        let instructions = build_subagent_instructions(&sources);
        (!instructions.is_empty()).then_some(instructions)
    }
}

/// Resolve a requested `working_dir` override against the parent session
/// directory. Relative paths are joined to the parent dir; the result must
/// canonicalize to an existing directory contained within the parent dir.
fn resolve_working_dir(parent_dir: &Path, requested: &str) -> Result<PathBuf, anyhow::Error> {
    let requested_path = PathBuf::from(requested);
    let resolved = if requested_path.is_absolute() {
        requested_path
    } else {
        parent_dir.join(&requested_path)
    };
    let canonical = resolved
        .canonicalize()
        .map_err(|e| anyhow::anyhow!("working_dir '{}' could not be resolved: {}", requested, e))?;
    let parent_canonical = parent_dir
        .canonicalize()
        .unwrap_or_else(|_| parent_dir.to_path_buf());
    if !canonical.starts_with(&parent_canonical) {
        anyhow::bail!(
            "working_dir '{}' is outside the parent session directory",
            requested
        );
    }
    if !canonical.is_dir() {
        anyhow::bail!("working_dir '{}' is not a directory", requested);
    }
    Ok(canonical)
}
