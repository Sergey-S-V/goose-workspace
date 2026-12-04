use super::base::ProviderType;
use super::provider_registry::ProviderRegistry;
use crate::config::declarative_providers::{custom_providers_dir, DeclarativeProviderConfig};
use crate::config::Config;
use anyhow::{bail, Context, Result};
use goose_sdk_types::custom_requests::{
    ConnectionProtocol, ProviderConnection, ProviderConnectionKey, SaveProviderConnectionRequest,
};
use std::path::PathBuf;

static WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn token_key(id: &str) -> String {
    format!("{}_API_KEY", id.replace('-', "_").to_uppercase())
}

fn secret_key(id: &str, key_id: &str) -> String {
    format!("{}_{}", token_key(id), key_id.replace('-', "_"))
}

fn key_token(id: &str, key_id: &str) -> Result<String> {
    Config::global()
        .get_secret(&secret_key(id, key_id))
        .or_else(|error| {
            if key_id == "legacy" {
                Config::global().get_secret(&token_key(id))
            } else {
                Err(error)
            }
        })
        .map_err(Into::into)
}

pub(super) fn priority_headers(
    id: &str,
    protocol: ConnectionProtocol,
) -> Result<Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)>> {
    let Ok(path) = connection_path(id) else {
        return Ok(Vec::new());
    };
    if !path.exists() {
        return Ok(Vec::new());
    }
    let connection = read(id)?;
    let mut headers = Vec::new();
    for key in connection.keys {
        let token = key_token(id, &key.id)?;
        let (name, value) = match protocol {
            ConnectionProtocol::Openai => ("authorization", format!("Bearer {token}")),
            ConnectionProtocol::Anthropic => ("x-api-key", token),
        };
        let mut value =
            reqwest::header::HeaderValue::from_str(&value).context("Invalid API key header")?;
        value.set_sensitive(true);
        headers.push((reqwest::header::HeaderName::from_static(name), value));
    }
    Ok(headers)
}

fn connection_path(id: &str) -> Result<PathBuf> {
    let suffix = id
        .strip_prefix("custom_")
        .context("Invalid custom provider id")?;
    uuid::Uuid::parse_str(suffix).context("Invalid custom provider id")?;
    Ok(custom_providers_dir().join(format!("workspace_{id}.json")))
}

fn has_token(id: &str) -> bool {
    Config::global()
        .get_secret::<String>(&token_key(id))
        .is_ok_and(|token| !token.trim().is_empty())
}

fn read(id: &str) -> Result<ProviderConnection> {
    let mut connection: ProviderConnection =
        serde_json::from_slice(&std::fs::read(connection_path(id)?)?)?;
    if connection.id != id {
        bail!("Provider id does not match its file");
    }
    if connection.keys.is_empty() && has_token(id) {
        connection.keys.push(ProviderConnectionKey {
            id: "legacy".into(),
            name: "Основной ключ".into(),
            has_token: true,
        });
    }
    for key in &mut connection.keys {
        key.has_token = key_token(id, &key.id).is_ok_and(|token| !token.trim().is_empty());
    }
    connection.has_token = connection.keys.iter().any(|key| key.has_token);
    if connection.models.is_empty() && !connection.model.is_empty() {
        connection.models = vec![connection.model.clone()];
    }
    Ok(connection)
}

pub fn list() -> Result<Vec<ProviderConnection>> {
    let directory = custom_providers_dir();
    if !directory.exists() {
        return Ok(Vec::new());
    }
    let mut connections = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let filename = entry.file_name().to_string_lossy().into_owned();
        if let Some(id) = filename
            .strip_prefix("workspace_")
            .and_then(|name| name.strip_suffix(".json"))
        {
            connections.push(read(id)?);
        }
    }
    connections.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(connections)
}

fn normalize_models(models: Vec<String>, fallback: &str) -> Result<Vec<String>> {
    let mut normalized: Vec<String> = Vec::new();
    for model in models {
        let model = model.trim();
        if model.is_empty() {
            continue;
        }
        if model.len() > 512 {
            bail!("Model ids must be shorter than 512 bytes");
        }
        if !normalized.iter().any(|existing| existing == model) {
            normalized.push(model.to_string());
        }
    }
    if normalized.is_empty() {
        normalized.push(fallback.to_string());
    }
    if normalized.len() > 100 {
        bail!("Add up to 100 models");
    }
    Ok(normalized)
}

fn normalize_url(raw: &str, protocol: ConnectionProtocol) -> Result<String> {
    let mut url =
        url::Url::parse(raw.trim()).context("Enter a complete API URL, including https://")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        bail!("API URL must use http:// or https://");
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        bail!("Enter the API token separately; the URL must not contain credentials, query parameters or fragments");
    }
    let path = url.path().trim_end_matches('/');
    let normalized = match protocol {
        ConnectionProtocol::Openai if path.ends_with("/chat/completions") => path.to_string(),
        ConnectionProtocol::Openai if path.is_empty() => "/v1/chat/completions".to_string(),
        ConnectionProtocol::Openai => format!("{path}/chat/completions"),
        ConnectionProtocol::Anthropic => path
            .strip_suffix("/v1/messages")
            .or_else(|| path.strip_suffix("/v1"))
            .unwrap_or(path)
            .to_string(),
    };
    url.set_path(&normalized);
    Ok(url.to_string().trim_end_matches('/').to_string())
}

fn definition(connection: &ProviderConnection) -> Result<DeclarativeProviderConfig> {
    let models = if connection.models.is_empty() {
        vec![connection.model.clone()]
    } else {
        connection.models.clone()
    };
    Ok(serde_json::from_value(serde_json::json!({
        "name": connection.id, "display_name": connection.name,
        "engine": match connection.protocol { ConnectionProtocol::Openai => "openai", ConnectionProtocol::Anthropic => "anthropic" },
        "base_url": normalize_url(&connection.base_url, connection.protocol)?,
        "api_key_env": token_key(&connection.id), "requires_auth": true,
        "models": models.iter().map(|name| serde_json::json!({ "name": name })).collect::<Vec<_>>(),
        "dynamic_models": false,
        "supports_streaming": true, "skip_canonical_filtering": true,
    }))?)
}

pub(crate) fn register(
    registry: &mut ProviderRegistry,
    connection: &ProviderConnection,
) -> Result<()> {
    let config = definition(connection)?;
    let captured = config.clone();
    let identity = config.clone();
    let id = connection.id.clone();
    match connection.protocol {
        ConnectionProtocol::Openai => registry.register_with_name_and_inventory_configured::<super::openai_def::OpenAiProviderDef, _, _, _>(
            &config, ProviderType::Custom, false,
            move |tls| super::openai_def::from_custom_config(captured.clone(), tls),
            move || super::inventory::declarative_inventory_identity(&identity),
            move || has_token(&id),
        ),
        ConnectionProtocol::Anthropic => registry.register_with_name_and_inventory_configured::<super::anthropic_def::AnthropicProviderDef, _, _, _>(
            &config, ProviderType::Custom, false,
            move |tls| super::anthropic_def::from_custom_config(captured.clone(), tls),
            move || super::inventory::declarative_inventory_identity(&identity),
            move || has_token(&id),
        ),
    }
    Ok(())
}

pub async fn save(request: SaveProviderConnectionRequest) -> Result<ProviderConnection> {
    let _guard = WRITES.lock().await;
    let previous = request.id.as_deref().map(read).transpose()?;
    let id = request
        .id
        .unwrap_or_else(|| format!("custom_{}", uuid::Uuid::new_v4()));
    let name = request.name.trim();
    let model = request.model.trim();
    if name.is_empty() || name.len() > 160 {
        bail!("Enter a provider name (up to 160 bytes)");
    }
    if model.is_empty()
        && request
            .models
            .as_ref()
            .is_none_or(|models| models.iter().all(|model| model.trim().is_empty()))
    {
        bail!("Enter at least one model id (up to 512 bytes)");
    }
    if model.len() > 512 {
        bail!("Model ids must be shorter than 512 bytes");
    }
    let token = request
        .token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty());
    if request.keys.is_none() && token.is_none() && !has_token(&id) {
        bail!("Enter the provider API token");
    }
    if token.is_some_and(|token| token.chars().any(char::is_control)) {
        bail!("API token must not contain line breaks or control characters");
    }
    let mut connection = ProviderConnection {
        id,
        name: name.into(),
        protocol: request.protocol,
        base_url: normalize_url(&request.base_url, request.protocol)?,
        model: model.into(),
        has_token: true,
        keys: previous
            .as_ref()
            .map(|connection| connection.keys.clone())
            .unwrap_or_default(),
        models: Vec::new(),
    };
    connection.models = normalize_models(request.models.unwrap_or_default(), &connection.model)?;
    connection.model = connection.models[0].clone();
    definition(&connection)?;
    let path = connection_path(&connection.id)?;
    std::fs::create_dir_all(custom_providers_dir())?;
    let mut updates = Vec::new();
    if let Some(keys) = request.keys {
        if keys.is_empty() || keys.len() > 32 {
            bail!("Add between 1 and 32 API keys");
        }
        connection.keys.clear();
        for key in keys {
            let key_id = match key.id {
                Some(key_id)
                    if previous.as_ref().is_some_and(|previous| {
                        previous.keys.iter().any(|key| key.id == key_id)
                    }) =>
                {
                    key_id
                }
                Some(_) => bail!("Unknown API key id"),
                None => uuid::Uuid::new_v4().to_string(),
            };
            if connection.keys.iter().any(|key| key.id == key_id) {
                bail!("Duplicate API key id");
            }
            let name = key.name.trim();
            if name.is_empty() || name.len() > 160 {
                bail!("Enter a key name (up to 160 bytes)");
            }
            let value = key
                .token
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if let Some(value) = value {
                reqwest::header::HeaderValue::from_str(value).context("Invalid API token")?;
                updates.push((secret_key(&connection.id, &key_id), value.to_string()));
            } else if !previous.as_ref().is_some_and(|previous| {
                previous
                    .keys
                    .iter()
                    .any(|key| key.id == key_id && key.has_token)
            }) {
                bail!("Enter a token for each new key");
            }
            connection.keys.push(ProviderConnectionKey {
                id: key_id,
                name: name.into(),
                has_token: true,
            });
        }
    } else if let Some(token) = token {
        connection.keys = vec![ProviderConnectionKey {
            id: "legacy".into(),
            name: "Основной ключ".into(),
            has_token: true,
        }];
        updates.push((secret_key(&connection.id, "legacy"), token.to_string()));
    }
    if connection.keys.iter().any(|key| key.id == "legacy")
        && !updates
            .iter()
            .any(|(key, _)| *key == secret_key(&connection.id, "legacy"))
    {
        updates.push((
            secret_key(&connection.id, "legacy"),
            key_token(&connection.id, "legacy")?,
        ));
    }
    for (key, value) in updates {
        Config::global().set_secret(&key, &value)?;
    }
    // The provider builders resolve this compatibility secret before applying the ordered headers.
    if let Some(first) = connection.keys.first() {
        let token: String = Config::global().get_secret(&secret_key(&connection.id, &first.id))?;
        Config::global().set_secret(&token_key(&connection.id), &token)?;
    }
    super::private_file::write_private_file(&path, &serde_json::to_string_pretty(&connection)?)?;
    if let Some(previous) = previous {
        for key in previous.keys {
            if !connection.keys.iter().any(|current| current.id == key.id) {
                Config::global().delete_secret(&secret_key(&connection.id, &key.id))?;
            }
        }
    }
    Config::global().invalidate_secrets_cache();
    connection.has_token = has_token(&connection.id);
    super::init::reload_connection(&connection).await?;
    Ok(connection)
}

pub async fn delete(id: &str) -> Result<()> {
    let _guard = WRITES.lock().await;
    let connection = read(id)?;
    for key in connection.keys {
        if Config::global()
            .get_secret::<String>(&secret_key(id, &key.id))
            .is_ok()
        {
            Config::global().delete_secret(&secret_key(id, &key.id))?;
        }
    }
    Config::global().delete_secret(&token_key(id))?;
    std::fs::remove_file(connection_path(id)?)?;
    Config::global().invalidate_secrets_cache();
    super::init::remove_connection(id).await;
    Ok(())
}
