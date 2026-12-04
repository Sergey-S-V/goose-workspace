//! Goose-custom **agent → client** requests: server-initiated JSON-RPC requests
//! that expect a response from the client (unlike notifications, which are
//! fire-and-forget). This module aggregates their JSON schemas for the ACP
//! schema generator, parallel to `custom_notification_schemas`.
//!
//! To expose a new agent → client request in the generated schema, define its
//! params/response types (deriving `JsonSchema`) next to the feature that sends
//! it, then add a descriptor here.

use schemars::SchemaGenerator;

use crate::acp::custom_requests::CustomMethodSchema;

/// Schemas for every goose-custom agent → client request. Collected by the ACP
/// schema generator binary.
pub fn agent_request_schemas(_generator: &mut SchemaGenerator) -> Vec<CustomMethodSchema> {
    Vec::new()
}
