use super::{
    config_secret_value, default_inventory_identity_resolver, serialize_string_map,
    InventoryIdentityInput, InventoryRegistration,
};
use crate::config::Config;
use crate::providers::chatgpt_codex::TokenCache as ChatGptCodexTokenCache;
use crate::providers::formats::anthropic::ANTHROPIC_PROVIDER_NAME;

pub fn anthropic_inventory() -> InventoryRegistration {
    InventoryRegistration::new(true, || {
        let config = Config::global();
        let mut identity =
            InventoryIdentityInput::new(ANTHROPIC_PROVIDER_NAME, ANTHROPIC_PROVIDER_NAME)
                .with_public(
                    "host",
                    config
                        .get_param::<String>("ANTHROPIC_HOST")
                        .unwrap_or_else(|_| "https://api.anthropic.com".to_string()),
                );

        if let Some(api_key) = config_secret_value(config, "ANTHROPIC_API_KEY") {
            identity = identity.with_secret("api_key", api_key);
        }
        if let Ok(headers) = config
            .get_secret::<std::collections::HashMap<String, String>>("ANTHROPIC_CUSTOM_HEADERS")
        {
            identity = identity.with_secret("headers", serialize_string_map(&headers)?);
        }
        Ok(identity)
    })
}

pub fn chatgpt_codex_inventory() -> InventoryRegistration {
    InventoryRegistration {
        supports_refresh: false,
        identity: default_inventory_identity_resolver(),
        configured: None,
    }
    .with_configured(|| ChatGptCodexTokenCache::new().has_token())
}

pub fn refresh_only() -> InventoryRegistration {
    InventoryRegistration {
        supports_refresh: true,
        identity: default_inventory_identity_resolver(),
        configured: None,
    }
}
