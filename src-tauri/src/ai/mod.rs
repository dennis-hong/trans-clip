mod anthropic;
pub mod chatgpt_auth;
mod openai_chatgpt;
#[cfg(test)]
pub(crate) mod test_support;

use futures_util::StreamExt;
use genai::adapter::AdapterKind;
use genai::chat::{
    ChatMessage, ChatOptions, ChatRequest, ChatStreamEvent, ReasoningEffort, StopReason,
};
use genai::resolver::{AuthData, Endpoint};
use genai::{Client, ModelIden, ServiceTarget};
use serde::{Deserialize, Serialize};

pub const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com/v1";
pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
pub const DEFAULT_GOOGLE_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderKind {
    Anthropic,
    #[serde(rename = "openai")]
    OpenAi,
    Google,
}

impl ProviderKind {
    pub fn as_db_value(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::OpenAi => "openai",
            Self::Google => "google",
        }
    }

    pub fn from_db_value(value: &str) -> Option<Self> {
        match value {
            "anthropic" => Some(Self::Anthropic),
            "openai" => Some(Self::OpenAi),
            "google" => Some(Self::Google),
            _ => None,
        }
    }

    pub fn key_account(self) -> String {
        format!("provider:{}", self.as_db_value())
    }

    pub fn default_base_url(self) -> &'static str {
        match self {
            Self::Anthropic => DEFAULT_ANTHROPIC_BASE_URL,
            Self::OpenAi => DEFAULT_OPENAI_BASE_URL,
            Self::Google => DEFAULT_GOOGLE_BASE_URL,
        }
    }

    fn adapter_kind(self) -> AdapterKind {
        match self {
            Self::Anthropic => AdapterKind::Anthropic,
            Self::OpenAi => AdapterKind::OpenAIResp,
            Self::Google => AdapterKind::Gemini,
        }
    }

    pub fn default_api_interface(self) -> ApiInterface {
        match self {
            Self::Anthropic => ApiInterface::AnthropicMessages,
            Self::OpenAi => ApiInterface::OpenAiResponses,
            Self::Google => ApiInterface::GeminiGenerateContent,
        }
    }

    pub fn default_auth_scheme(self) -> AuthScheme {
        match self {
            Self::Anthropic => AuthScheme::XApiKey,
            Self::OpenAi => AuthScheme::Bearer,
            Self::Google => AuthScheme::XGoogApiKey,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApiInterface {
    AnthropicMessages,
    OpenAiResponses,
    GeminiGenerateContent,
}

impl ApiInterface {
    pub fn as_db_value(self) -> &'static str {
        match self {
            Self::AnthropicMessages => "anthropic_messages",
            Self::OpenAiResponses => "openai_responses",
            Self::GeminiGenerateContent => "gemini_generate_content",
        }
    }

    pub fn from_db_value(value: &str) -> Option<Self> {
        match value {
            "anthropic_messages" => Some(Self::AnthropicMessages),
            "openai_responses" => Some(Self::OpenAiResponses),
            "gemini_generate_content" => Some(Self::GeminiGenerateContent),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthScheme {
    Bearer,
    XApiKey,
    XGoogApiKey,
    /// OpenAI "Sign in with ChatGPT": no API key, a ChatGPT OAuth access token instead.
    ChatGptOAuth,
}

impl AuthScheme {
    pub fn as_db_value(self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::XApiKey => "x_api_key",
            Self::XGoogApiKey => "x_goog_api_key",
            Self::ChatGptOAuth => "chatgpt_oauth",
        }
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct ProviderConfig {
    pub id: String,
    pub display_name: String,
    pub provider_kind: ProviderKind,
    pub(crate) base_url: String,
    pub auth_scheme: AuthScheme,
    pub enabled: bool,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct ModelProfile {
    pub id: String,
    pub provider_config_id: String,
    pub display_name: String,
    pub model_id: String,
    pub api_interface: ApiInterface,
    pub supports_streaming: bool,
    pub max_output_tokens: i32,
    pub sort_order: i32,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct AiTextRequest {
    pub model_profile_id: Option<String>,
    pub system_prompt: Option<String>,
    pub user_prompt: String,
    pub max_output_tokens: i32,
    pub temperature: Option<f32>,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct AiTextResponse {
    pub text: String,
    pub provider_config_id: String,
    pub model_profile_id: String,
    pub model_id: String,
    pub input_tokens: Option<i32>,
    pub output_tokens: Option<i32>,
}

#[derive(Debug, Clone)]
pub enum AiStreamEvent {
    Delta { text: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub enum AiErrorCode {
    MissingApiKey,
    InvalidApiKey,
    InvalidEndpoint,
    UnsupportedModel,
    StreamParseError,
    NetworkError,
    ProviderError,
}

#[derive(Debug, Clone)]
pub struct AiError {
    pub code: AiErrorCode,
    pub message: String,
}

impl AiError {
    pub fn new(code: AiErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub struct AiResolvedRequest {
    pub provider_config: ProviderConfig,
    pub model_profile: ModelProfile,
    pub api_key: String,
    pub request: AiTextRequest,
}

impl TryFrom<crate::database::AiProviderConfigRow> for ProviderConfig {
    type Error = String;

    fn try_from(row: crate::database::AiProviderConfigRow) -> Result<Self, Self::Error> {
        // Credentials must never follow an address stored by an older version.
        let kind = ProviderKind::from_db_value(&row.id)
            .filter(|kind| kind.as_db_value() == row.provider_kind)
            .ok_or("지원하지 않는 AI 서비스입니다.")?;
        let auth_scheme = if kind == ProviderKind::OpenAi && row.auth_scheme == "chatgpt_oauth" {
            AuthScheme::ChatGptOAuth
        } else {
            kind.default_auth_scheme()
        };
        Ok(Self {
            id: row.id,
            display_name: row.display_name,
            provider_kind: kind,
            base_url: kind.default_base_url().to_string(),
            auth_scheme,
            enabled: row.enabled != 0,
        })
    }
}

impl TryFrom<crate::database::AiModelProfileRow> for ModelProfile {
    type Error = String;

    fn try_from(row: crate::database::AiModelProfileRow) -> Result<Self, Self::Error> {
        Ok(Self {
            id: row.id,
            provider_config_id: row.provider_config_id,
            display_name: row.display_name,
            model_id: row.model_id,
            api_interface: ApiInterface::from_db_value(&row.api_interface)
                .ok_or_else(|| "Invalid API interface".to_string())?,
            supports_streaming: row.supports_streaming != 0,
            max_output_tokens: row.max_output_tokens,
            sort_order: row.sort_order,
        })
    }
}

pub struct AiRuntime {
    client: Client,
    http: reqwest::Client,
}

impl Default for AiRuntime {
    fn default() -> Self {
        let http = crate::utils::streaming::anthropic_http_client().clone();
        Self {
            client: Client::builder().with_reqwest(http.clone()).build(),
            http,
        }
    }
}

impl AiRuntime {
    pub async fn complete(&self, resolved: AiResolvedRequest) -> Result<AiTextResponse, AiError> {
        if resolved.provider_config.auth_scheme == AuthScheme::ChatGptOAuth {
            return openai_chatgpt::complete(&self.http, resolved).await;
        }

        if let Some(tuning) = anthropic::latency_tuning(
            resolved.provider_config.provider_kind,
            &resolved.model_profile.model_id,
        ) {
            return anthropic::complete(&self.http, resolved, tuning).await;
        }

        let options = chat_options(&resolved);
        let target = service_target(&resolved);
        let chat_req = chat_request(&resolved.request);
        let response = self
            .client
            .exec_chat(target, chat_req, Some(&options))
            .await
            .map_err(map_genai_error)?;

        if let Some(err) = response
            .stop_reason
            .as_ref()
            .and_then(genai_stop_reason_error)
        {
            return Err(err);
        }

        let input_tokens = response.usage.prompt_tokens;
        let output_tokens = response.usage.completion_tokens;
        let text = response
            .first_text()
            .map(ToString::to_string)
            .ok_or_else(|| AiError::new(AiErrorCode::ProviderError, "missing response text"))?;

        Ok(AiTextResponse {
            text,
            provider_config_id: resolved.provider_config.id,
            model_profile_id: resolved.model_profile.id,
            model_id: resolved.model_profile.model_id,
            input_tokens,
            output_tokens,
        })
    }

    pub async fn stream(
        &self,
        resolved: AiResolvedRequest,
        mut on_event: impl FnMut(AiStreamEvent),
    ) -> Result<AiTextResponse, AiError> {
        if !resolved.model_profile.supports_streaming {
            return Err(AiError::new(
                AiErrorCode::UnsupportedModel,
                "selected model profile does not support streaming",
            ));
        }

        if resolved.provider_config.auth_scheme == AuthScheme::ChatGptOAuth {
            return openai_chatgpt::stream(&self.http, resolved, on_event).await;
        }

        if let Some(tuning) = anthropic::latency_tuning(
            resolved.provider_config.provider_kind,
            &resolved.model_profile.model_id,
        ) {
            return anthropic::stream(&self.http, resolved, tuning, on_event).await;
        }

        let options = chat_options(&resolved)
            .with_capture_content(true)
            .with_capture_usage(true);
        let target = service_target(&resolved);
        let chat_req = chat_request(&resolved.request);
        let response = self
            .client
            .exec_chat_stream(target, chat_req, Some(&options))
            .await
            .map_err(map_genai_error)?;

        let mut stream = response.stream;
        let mut full_text = String::new();
        let mut input_tokens = None;
        let mut output_tokens = None;
        let mut stop_error = None;

        while let Some(event) = stream.next().await {
            match event.map_err(map_genai_error)? {
                ChatStreamEvent::Chunk(chunk) => {
                    full_text.push_str(&chunk.content);
                    on_event(AiStreamEvent::Delta {
                        text: chunk.content,
                    });
                }
                ChatStreamEvent::End(end) => {
                    stop_error = end
                        .captured_stop_reason
                        .as_ref()
                        .and_then(genai_stop_reason_error);
                    if let Some(usage) = &end.captured_usage {
                        input_tokens = usage.prompt_tokens;
                        output_tokens = usage.completion_tokens;
                    }
                    if full_text.is_empty() {
                        if let Some(text) = end.captured_first_text() {
                            full_text = text.to_string();
                        }
                    }
                }
                ChatStreamEvent::Start
                | ChatStreamEvent::ReasoningChunk(_)
                | ChatStreamEvent::ThoughtSignatureChunk(_)
                | ChatStreamEvent::ToolCallChunk(_) => {}
            }
        }

        if let Some(err) = stop_error {
            return Err(err);
        }

        if full_text.is_empty() {
            return Err(AiError::new(
                AiErrorCode::StreamParseError,
                "stream completed without text",
            ));
        }

        Ok(AiTextResponse {
            text: full_text,
            provider_config_id: resolved.provider_config.id,
            model_profile_id: resolved.model_profile.id,
            model_id: resolved.model_profile.model_id,
            input_tokens,
            output_tokens,
        })
    }

    #[allow(dead_code)]
    pub async fn validate_key(
        &self,
        provider_config: ProviderConfig,
        model_profile: ModelProfile,
        api_key: String,
    ) -> Result<bool, AiError> {
        let request = AiTextRequest {
            model_profile_id: Some(model_profile.id.clone()),
            system_prompt: None,
            user_prompt: "Reply with ok.".to_string(),
            max_output_tokens: 1,
            temperature: None,
        };

        let resolved = AiResolvedRequest {
            provider_config,
            model_profile,
            api_key,
            request,
        };

        match self.complete(resolved).await {
            Ok(_) => Ok(true),
            Err(err) if err.code == AiErrorCode::InvalidApiKey => Ok(false),
            Err(err) => Err(err),
        }
    }
}

fn chat_request(request: &AiTextRequest) -> ChatRequest {
    let mut chat_req = ChatRequest::new(vec![ChatMessage::user(request.user_prompt.clone())]);
    if let Some(system_prompt) = &request.system_prompt {
        chat_req = chat_req.with_system(system_prompt.clone());
    }
    chat_req
}

fn chat_options(resolved: &AiResolvedRequest) -> ChatOptions {
    let request = &resolved.request;
    let mut options =
        ChatOptions::default().with_max_tokens(request.max_output_tokens.max(1) as u32);
    if let Some(temperature) = request.temperature {
        options = options.with_temperature(temperature as f64);
    }
    if let Some(effort) = low_latency_reasoning_effort(
        resolved.provider_config.provider_kind,
        &resolved.model_profile.model_id,
    ) {
        options = options.with_reasoning_effort(effort);
    }
    options
}

/// Short text tasks (translate/polish) do not benefit from deep reasoning, and the
/// default reasoning depth delays the first streamed token. Only known reasoning
/// model families accept this parameter.
fn low_latency_reasoning_effort(
    provider_kind: ProviderKind,
    model_id: &str,
) -> Option<ReasoningEffort> {
    let supports_reasoning = match provider_kind {
        ProviderKind::OpenAi => model_id.starts_with("gpt-5") || model_id.starts_with("gpt-6"),
        ProviderKind::Google => model_id.contains("gemini-3") || model_id.contains("gemini-2.5"),
        ProviderKind::Anthropic => false,
    };
    supports_reasoning.then_some(ReasoningEffort::Low)
}

/// Builds the user-facing error for responses that ended abnormally.
pub(crate) fn stop_reason_error(reason: &str) -> Option<AiError> {
    match reason {
        "max_tokens" | "length" | "MAX_TOKENS" | "incomplete" => Some(AiError::new(
            AiErrorCode::ProviderError,
            "응답이 최대 출력 길이에서 잘렸습니다. 설정에서 모델의 최대 출력 토큰을 늘려 주세요.",
        )),
        "refusal" => Some(AiError::new(
            AiErrorCode::ProviderError,
            "모델이 이 요청의 처리를 거부했습니다.",
        )),
        _ => None,
    }
}

fn genai_stop_reason_error(reason: &StopReason) -> Option<AiError> {
    match reason {
        StopReason::MaxTokens(_) => stop_reason_error("max_tokens"),
        StopReason::Other(reason) => stop_reason_error(reason),
        _ => None,
    }
}

fn service_target(resolved: &AiResolvedRequest) -> ServiceTarget {
    ServiceTarget {
        endpoint: Endpoint::from_owned(format!("{}/", resolved.provider_config.base_url)),
        auth: AuthData::from_single(resolved.api_key.clone()),
        model: ModelIden::new(
            resolved.provider_config.provider_kind.adapter_kind(),
            resolved.model_profile.model_id.clone(),
        ),
    }
}

fn map_genai_error(err: genai::Error) -> AiError {
    let message = err.to_string();
    let lower = message.to_ascii_lowercase();
    let code = if lower.contains("401")
        || lower.contains("unauthorized")
        || lower.contains("api key")
    {
        AiErrorCode::InvalidApiKey
    } else if lower.contains("endpoint") || lower.contains("url") {
        AiErrorCode::InvalidEndpoint
    } else if lower.contains("network") || lower.contains("connection") || lower.contains("timeout")
    {
        AiErrorCode::NetworkError
    } else {
        AiErrorCode::ProviderError
    };

    AiError::new(code, message)
}

#[cfg(test)]
mod tests {
    use super::test_support::{one_shot_server, resolved_request};
    use super::{AiRuntime, ProviderKind};

    /// Sends a request to a fake endpoint that always fails and returns what it received.
    async fn captured_request(provider_kind: ProviderKind, model_id: &str) -> String {
        let response =
            "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"
                .to_string();
        let (base_url, server) = one_shot_server(response).await;
        let resolved = resolved_request(provider_kind, model_id, &base_url);
        let _ = AiRuntime::default().complete(resolved).await;
        server.await.expect("server task should finish")
    }

    #[tokio::test]
    async fn openai_reasoning_models_request_low_reasoning_effort() {
        let received = captured_request(ProviderKind::OpenAi, "gpt-6.1-sol").await;
        assert!(received.contains("\"effort\":\"low\""), "{received}");

        let received = captured_request(ProviderKind::OpenAi, "gpt-6-luna").await;
        assert!(received.contains("\"effort\":\"low\""), "{received}");
    }

    #[tokio::test]
    async fn openai_non_reasoning_models_do_not_get_reasoning_effort() {
        let received = captured_request(ProviderKind::OpenAi, "gpt-4.1").await;
        assert!(!received.contains("\"effort\""), "{received}");
    }

    #[tokio::test]
    async fn gemini_3_models_request_low_thinking_level() {
        for model in ["gemini-3.8-flash", "gemini-3.1-pro-preview"] {
            let received = captured_request(ProviderKind::Google, model).await;
            assert!(
                received.contains("\"thinkingLevel\":\"LOW\""),
                "{model}: {received}"
            );
        }
    }

    #[tokio::test]
    async fn claude_5_5_models_bypass_genai_and_use_direct_client() {
        let received = captured_request(ProviderKind::Anthropic, "claude-sonnet-5-5").await;
        assert!(received.contains("\"between_tools\""), "{received}");
        assert!(received.contains("\"effort\":\"medium\""), "{received}");
    }

    #[tokio::test]
    async fn other_claude_models_keep_using_genai_without_thinking_overrides() {
        let received = captured_request(ProviderKind::Anthropic, "claude-haiku-4-5-20251001").await;
        assert!(received.starts_with("POST /v1/messages "), "{received}");
        assert!(!received.contains("between_tools"), "{received}");
        assert!(!received.contains("\"thinking\""), "{received}");
    }
}
