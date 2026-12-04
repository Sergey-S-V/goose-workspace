use agent_client_protocol::{JsonRpcRequest, JsonRpcResponse};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionProtocol {
    #[default]
    Openai,
    Anthropic,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConnection {
    pub id: String,
    pub name: String,
    pub protocol: ConnectionProtocol,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub has_token: bool,
    #[serde(default)]
    pub keys: Vec<ProviderConnectionKey>,
    #[serde(default)]
    pub models: Vec<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConnectionKey {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub has_token: bool,
}

#[derive(Default, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SaveProviderConnectionKey {
    pub id: Option<String>,
    pub name: String,
    pub token: Option<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema, JsonRpcRequest)]
#[request(method = "_goose/unstable/providers/connections/list", response = ListProviderConnectionsResponse)]
pub struct ListProviderConnectionsRequest {}

#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema, JsonRpcResponse)]
pub struct ListProviderConnectionsResponse {
    pub connections: Vec<ProviderConnection>,
}

#[derive(Default, Clone, Serialize, Deserialize, JsonSchema, JsonRpcRequest)]
#[request(method = "_goose/unstable/providers/connections/save", response = SaveProviderConnectionResponse)]
#[serde(rename_all = "camelCase")]
pub struct SaveProviderConnectionRequest {
    pub id: Option<String>,
    pub name: String,
    pub protocol: ConnectionProtocol,
    pub base_url: String,
    pub model: String,
    pub token: Option<String>,
    pub keys: Option<Vec<SaveProviderConnectionKey>>,
    pub models: Option<Vec<String>>,
}

impl std::fmt::Debug for SaveProviderConnectionRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SaveProviderConnectionRequest")
            .field("protocol", &self.protocol)
            .field("token", &self.token.as_ref().map(|_| "[REDACTED]"))
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema, JsonRpcResponse)]
pub struct SaveProviderConnectionResponse {
    pub connection: ProviderConnection,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema, JsonRpcRequest)]
#[request(method = "_goose/unstable/providers/connections/delete", response = super::EmptyResponse)]
pub struct DeleteProviderConnectionRequest {
    pub id: String,
}
