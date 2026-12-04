use super::{
    anthropic_def::AnthropicProviderDef,
    base::{Provider, ProviderMetadata, ProviderType},
    chatgpt_codex::ChatGptCodexProvider,
    provider_registry::{ProviderEntry, ProviderRegistry},
};
use crate::config::ExtensionConfig;
use anyhow::Result;
use std::sync::{Arc, RwLock};
use tokio::sync::OnceCell;

static REGISTRY: OnceCell<RwLock<ProviderRegistry>> = OnceCell::const_new();

async fn init_registry() -> RwLock<ProviderRegistry> {
    let tls = crate::config::tls::provider_tls_config_from_config(crate::config::Config::global())
        .expect("invalid provider TLS config");
    let mut registry = ProviderRegistry::new(tls).with_providers(|registry| {
        registry.register_with_inventory::<AnthropicProviderDef>(
            true,
            Some(super::inventory::registrations::anthropic_inventory()),
        );
        registry.register_with_inventory::<ChatGptCodexProvider>(
            true,
            Some(super::inventory::registrations::chatgpt_codex_inventory()),
        );
        registry.register_with_inventory::<super::lmstudio::LmStudioProviderDef>(
            true,
            Some(super::inventory::registrations::refresh_only()),
        );
    });
    registry.set_cleanup(
        "chatgpt_codex",
        Arc::new(|| Box::pin(ChatGptCodexProvider::cleanup())),
    );
    match super::connections::list() {
        Ok(connections) => {
            for connection in connections {
                if let Err(error) = super::connections::register(&mut registry, &connection) {
                    tracing::error!(provider = %connection.id, %error, "Invalid custom provider configuration");
                }
            }
        }
        Err(error) => tracing::error!(%error, "Cannot load custom provider connections"),
    }
    RwLock::new(registry)
}

pub(super) async fn reload_connection(
    connection: &goose_sdk_types::custom_requests::ProviderConnection,
) -> Result<()> {
    super::connections::register(&mut get_registry().await.write().unwrap(), connection)
}

pub(super) async fn remove_connection(id: &str) {
    get_registry().await.write().unwrap().entries.remove(id);
}

async fn get_registry() -> &'static RwLock<ProviderRegistry> {
    REGISTRY.get_or_init(init_registry).await
}

pub async fn providers() -> Vec<(ProviderMetadata, ProviderType)> {
    get_registry()
        .await
        .read()
        .unwrap()
        .all_metadata_with_types()
}

pub async fn get_from_registry(name: &str) -> Result<ProviderEntry> {
    let guard = get_registry().await.read().unwrap();
    guard
        .entries
        .get(name)
        .ok_or_else(|| anyhow::anyhow!("Unknown provider: {}", name))
        .cloned()
}

pub async fn inventory_identity(name: &str) -> Result<super::inventory::InventoryIdentityInput> {
    get_from_registry(name).await?.inventory_identity()
}

pub async fn create(name: &str, extensions: Vec<ExtensionConfig>) -> Result<Arc<dyn Provider>> {
    let entry = get_from_registry(name).await?;
    entry.create(extensions).await
}

pub async fn create_with_default_model(
    name: impl AsRef<str>,
    extensions: Vec<ExtensionConfig>,
) -> Result<Arc<dyn Provider>> {
    get_from_registry(name.as_ref())
        .await?
        .create_with_default_model(extensions)
        .await
}

pub async fn cleanup_provider(name: &str) -> Result<()> {
    let cleanup_fn = {
        let registry = get_registry().await.read().unwrap();
        registry
            .entries
            .get(name)
            .and_then(|entry| entry.cleanup.clone())
    };
    if let Some(cleanup) = cleanup_fn {
        return cleanup().await;
    }
    Ok(())
}
