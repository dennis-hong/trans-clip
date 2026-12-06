//! OpenAI Responses API client for "Sign in with ChatGPT" (token sharing).
//!
//! Token sharing accepts a narrower request than the API-key path: `store: false`
//! and `stream: true` are required, the system prompt goes in `instructions`, and
//! `max_output_tokens` / `temperature` must be omitted. `genai` always sends those
//! limits, so these requests are built here instead.

use futures_util::StreamExt;
use serde_json::{json, Value};

use super::{
    normalize_provider_base_url, stop_reason_error, AiError, AiErrorCode, AiResolvedRequest,
    AiStreamEvent, AiTextResponse, ProviderKind,
};

fn responses_url(base_url: &str) -> Result<String, AiError> {
    let normalized = normalize_provider_base_url(ProviderKind::OpenAi, base_url)
        .map_err(|err| AiError::new(AiErrorCode::InvalidEndpoint, err))?;
    Ok(format!("{}/responses", normalized.trim_end_matches('/')))
}

pub fn request_body(resolved: &AiResolvedRequest) -> Value {
    let request = &resolved.request;
    let model_id = &resolved.model_profile.model_id;
    let mut body = json!({
        "model": model_id,
        "input": [{ "role": "user", "content": request.user_prompt }],
        "store": false,
        "stream": true,
    });
    if let Some(system) = &request.system_prompt {
        body["instructions"] = json!(system);
    }
    // Short translate/polish tasks: keep reasoning shallow so the first token arrives quickly.
    if model_id.starts_with("gpt-5") || model_id.starts_with("gpt-6") {
        body["reasoning"] = json!({ "effort": "low" });
    }
    body
}

/// Error codes OpenAI returns when the plan cannot serve the request.
fn sharing_error_message(code: &str) -> Option<&'static str> {
    Some(match code {
        "subscription_sharing_usage_limit_exceeded"
        | "subscription_sharing_workplace_individual_usage_limit_exceeded" => {
            "ChatGPT 플랜의 사용 한도에 도달했습니다. 잠시 후 다시 시도하거나 API 키 방식을 사용해 주세요."
        }
        "subscription_sharing_user_not_eligible" => {
            "이 ChatGPT 계정은 플랜 공유를 사용할 수 없습니다. API 키 방식을 사용해 주세요."
        }
        "subscription_sharing_unsupported_capability" | "subscription_sharing_route_not_supported" => {
            "선택한 모델은 ChatGPT 로그인으로 사용할 수 없습니다. 다른 OpenAI 모델을 선택해 주세요."
        }
        "subscription_sharing_invalid_user"
        | "chatpass_v2_scope_not_authorized"
        | "chatpass_v2_invalid_authorization_context" => {
            "ChatGPT 플랜 사용 권한이 없습니다. 설정에서 다시 로그인해 주세요."
        }
        _ => return None,
    })
}

fn provider_error(code: Option<&str>, message: Option<&str>, fallback: &str) -> AiError {
    if let Some(friendly) = code.and_then(sharing_error_message) {
        let error_code =
            if code.is_some_and(|c| c.starts_with("chatpass") || c.ends_with("invalid_user")) {
                AiErrorCode::InvalidApiKey
            } else {
                AiErrorCode::ProviderError
            };
        return AiError::new(error_code, friendly);
    }
    AiError::new(
        AiErrorCode::ProviderError,
        format!("OpenAI (ChatGPT) error: {}", message.unwrap_or(fallback)),
    )
}

fn map_http_error(status: u16, body: &str) -> AiError {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let error = parsed.as_ref().map(|value| &value["error"]);
    let code = error.and_then(|e| e["code"].as_str().or_else(|| e["type"].as_str()));
    let message = error.and_then(|e| e["message"].as_str());

    if code.and_then(sharing_error_message).is_none() && status == 401 {
        return AiError::new(
            AiErrorCode::InvalidApiKey,
            "ChatGPT 로그인이 만료되었거나 유효하지 않습니다. 설정에서 다시 로그인해 주세요.",
        );
    }
    let fallback: String = body.chars().take(500).collect();
    let mut err = provider_error(code, message, &fallback);
    if !err.message.contains(&status.to_string()) && err.message.starts_with("OpenAI") {
        err.message = format!("{} ({status})", err.message);
    }
    err
}

#[derive(Default)]
struct StreamState {
    text: String,
    input_tokens: Option<i32>,
    output_tokens: Option<i32>,
    completed: bool,
}

fn read_usage(state: &mut StreamState, response: &Value) {
    state.input_tokens = response["usage"]["input_tokens"].as_i64().map(|v| v as i32);
    state.output_tokens = response["usage"]["output_tokens"]
        .as_i64()
        .map(|v| v as i32);
}

/// Applies one SSE `data:` payload. Returns the text delta, if any.
fn apply_event(state: &mut StreamState, data: &str) -> Result<Option<String>, AiError> {
    let Ok(event) = serde_json::from_str::<Value>(data) else {
        return Ok(None);
    };
    match event["type"].as_str() {
        Some("response.output_text.delta") => {
            if let Some(delta) = event["delta"].as_str() {
                state.text.push_str(delta);
                return Ok(Some(delta.to_string()));
            }
        }
        Some("response.completed") => {
            read_usage(state, &event["response"]);
            state.completed = true;
        }
        Some("response.incomplete") => {
            let reason = event["response"]["incomplete_details"]["reason"]
                .as_str()
                .unwrap_or("incomplete");
            return Err(stop_reason_error(reason)
                .or_else(|| stop_reason_error("incomplete"))
                .unwrap_or_else(|| AiError::new(AiErrorCode::ProviderError, reason.to_string())));
        }
        Some("response.failed") => {
            let error = &event["response"]["error"];
            return Err(provider_error(
                error["code"].as_str(),
                error["message"].as_str(),
                "response failed",
            ));
        }
        Some("error") => {
            let error = if event["error"].is_object() {
                &event["error"]
            } else {
                &event
            };
            return Err(provider_error(
                error["code"].as_str(),
                error["message"].as_str(),
                "stream error",
            ));
        }
        _ => {}
    }
    Ok(None)
}

fn apply_line(
    state: &mut StreamState,
    raw_line: &[u8],
    on_event: &mut impl FnMut(AiStreamEvent),
) -> Result<(), AiError> {
    let line = String::from_utf8_lossy(raw_line);
    let Some(data) = line.trim().strip_prefix("data:") else {
        return Ok(());
    };
    if let Some(text) = apply_event(state, data.trim_start())? {
        on_event(AiStreamEvent::Delta { text });
    }
    Ok(())
}

pub async fn stream(
    client: &reqwest::Client,
    resolved: AiResolvedRequest,
    mut on_event: impl FnMut(AiStreamEvent),
) -> Result<AiTextResponse, AiError> {
    let url = responses_url(&resolved.provider_config.base_url)?;
    let response = client
        .post(url)
        .bearer_auth(&resolved.api_key)
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .json(&request_body(&resolved))
        .send()
        .await
        .map_err(|err| AiError::new(AiErrorCode::NetworkError, format!("Network error: {err}")))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        return Err(map_http_error(status, &text));
    }

    let mut state = StreamState::default();
    // Decode only complete lines: a chunk can end inside a multi-byte character.
    let mut buffer: Vec<u8> = Vec::new();
    let mut bytes = response.bytes_stream();
    while let Some(chunk) = bytes.next().await {
        let chunk = chunk.map_err(|err| {
            AiError::new(AiErrorCode::NetworkError, format!("Network error: {err}"))
        })?;
        buffer.extend_from_slice(&chunk);
        while let Some(pos) = buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = buffer.drain(..=pos).collect();
            apply_line(&mut state, &line, &mut on_event)?;
        }
    }
    if !buffer.is_empty() {
        apply_line(&mut state, &buffer, &mut on_event)?;
    }

    // `response.completed` is the only success signal.
    if !state.completed {
        return Err(AiError::new(
            AiErrorCode::StreamParseError,
            "응답 스트림이 완료 신호 없이 끊겼습니다. 다시 시도해 주세요.",
        ));
    }
    if state.text.is_empty() {
        return Err(AiError::new(
            AiErrorCode::StreamParseError,
            "response completed without text",
        ));
    }
    Ok(AiTextResponse {
        text: state.text,
        provider_config_id: resolved.provider_config.id,
        model_profile_id: resolved.model_profile.id,
        model_id: resolved.model_profile.model_id,
        input_tokens: state.input_tokens,
        output_tokens: state.output_tokens,
    })
}

/// Token sharing is stream-only, so a plain completion collects the stream.
pub async fn complete(
    client: &reqwest::Client,
    resolved: AiResolvedRequest,
) -> Result<AiTextResponse, AiError> {
    stream(client, resolved, |_| {}).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::test_support::{http_response, one_shot_server, resolved_request};

    fn resolved(model_id: &str, base_url: &str) -> AiResolvedRequest {
        let mut request = resolved_request(ProviderKind::OpenAi, model_id, base_url);
        request.request.system_prompt = Some("Translate to English.".to_string());
        request
    }

    #[test]
    fn builds_token_sharing_request_body() {
        let body = request_body(&resolved("gpt-6.1-sol", "https://api.openai.com/v1"));
        assert_eq!(body["model"], "gpt-6.1-sol");
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert_eq!(body["instructions"], "Translate to English.");
        assert_eq!(
            body["input"],
            json!([{ "role": "user", "content": "안녕" }])
        );
        assert_eq!(body["reasoning"], json!({ "effort": "low" }));
        for forbidden in [
            "max_output_tokens",
            "temperature",
            "top_p",
            "metadata",
            "user",
        ] {
            assert!(body.get(forbidden).is_none(), "{forbidden} must be omitted");
        }

        let body = request_body(&resolved("gpt-4.1", "https://api.openai.com/v1"));
        assert!(body.get("reasoning").is_none());
    }

    #[tokio::test]
    async fn streams_text_with_bearer_token() {
        let sse = concat!(
            "event: response.created\n",
            "data: {\"type\":\"response.created\",\"response\":{}}\n\n",
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hel\"}\n\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"lo 안녕\"}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":12,\"output_tokens\":3}}}\n\n",
        );
        let (base, server) = one_shot_server(http_response("text/event-stream", sse)).await;
        let mut deltas = Vec::new();
        let response = stream(
            &reqwest::Client::new(),
            resolved("gpt-6.1-sol", &base),
            |event| {
                let AiStreamEvent::Delta { text } = event;
                deltas.push(text);
            },
        )
        .await
        .expect("stream should succeed");
        let received = server.await.unwrap();

        assert!(received.starts_with("POST /v1/responses "), "{received}");
        assert!(
            received
                .to_ascii_lowercase()
                .contains("authorization: bearer test-key"),
            "{received}"
        );
        assert!(received.contains("\"store\":false"), "{received}");
        assert_eq!(deltas, vec!["Hel", "lo 안녕"]);
        assert_eq!(response.text, "Hello 안녕");
        assert_eq!(response.input_tokens, Some(12));
        assert_eq!(response.output_tokens, Some(3));
    }

    #[tokio::test]
    async fn reports_plan_usage_limit_from_failed_response() {
        let sse = "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"subscription_sharing_usage_limit_exceeded\",\"message\":\"limit\"}}}\n\n";
        let (base, server) = one_shot_server(http_response("text/event-stream", sse)).await;
        let err = complete(&reqwest::Client::new(), resolved("gpt-6.1-sol", &base))
            .await
            .expect_err("should fail");
        server.await.unwrap();
        assert_eq!(err.code, AiErrorCode::ProviderError);
        assert!(err.message.contains("사용 한도"), "{}", err.message);
    }

    #[tokio::test]
    async fn stream_without_completion_is_an_error() {
        let sse = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n";
        let (base, server) = one_shot_server(http_response("text/event-stream", sse)).await;
        let err = complete(&reqwest::Client::new(), resolved("gpt-6.1-sol", &base))
            .await
            .expect_err("should fail");
        server.await.unwrap();
        assert_eq!(err.code, AiErrorCode::StreamParseError);
    }

    #[test]
    fn maps_unauthorized_to_sign_in_error() {
        let err = map_http_error(401, "{\"error\":{\"message\":\"bad token\"}}");
        assert_eq!(err.code, AiErrorCode::InvalidApiKey);
        assert!(err.message.contains("다시 로그인"), "{}", err.message);

        let err = map_http_error(
            403,
            "{\"error\":{\"code\":\"chatpass_v2_scope_not_authorized\",\"message\":\"no\"}}",
        );
        assert_eq!(err.code, AiErrorCode::InvalidApiKey);

        let err = map_http_error(400, "{\"error\":{\"message\":\"Unsupported model\"}}");
        assert_eq!(err.code, AiErrorCode::ProviderError);
        assert!(err.message.contains("Unsupported model"), "{}", err.message);
        assert!(err.message.contains("400"), "{}", err.message);
    }
}
