use super::base::{ProviderDef, ProviderDescriptor, ProviderMetadata};
use anyhow::Result;
use futures::future::BoxFuture;
use goose_providers::openai::OpenAiProvider;

pub struct LmStudioProviderDef;

fn definition() -> crate::config::DeclarativeProviderConfig {
    serde_json::from_str(include_str!(
        "../../../goose-providers/src/declarative/definitions/lmstudio.json"
    ))
    .expect("bundled LM Studio definition must be valid")
}

impl ProviderDescriptor for LmStudioProviderDef {
    fn metadata() -> ProviderMetadata {
        let mut metadata = OpenAiProvider::metadata();
        metadata.name = "lmstudio".into();
        metadata.display_name = "LM Studio".into();
        metadata.description = "Local models served by LM Studio".into();
        metadata.default_model = "local-model".into();
        metadata.config_keys = vec![
            super::base::ConfigKey::new(
                "LMSTUDIO_HOST",
                false,
                false,
                Some("http://localhost:1234"),
                true,
            ),
            super::base::ConfigKey::new("LMSTUDIO_API_KEY", false, true, None, true),
        ];
        metadata.setup = None;
        metadata
    }
}

impl ProviderDef for LmStudioProviderDef {
    type Provider = OpenAiProvider;

    fn from_env(
        _extensions: Vec<crate::config::ExtensionConfig>,
        tls: Option<super::api_client::TlsConfig>,
    ) -> BoxFuture<'static, Result<Self::Provider>> {
        Box::pin(async move {
            let mut config = definition();
            config.base_url = crate::config::declarative_providers::expand_env_vars(
                &config.base_url,
                config.env_vars.as_deref().unwrap_or_default(),
            )?;
            super::openai_def::from_custom_config(config, tls)
        })
    }
}
