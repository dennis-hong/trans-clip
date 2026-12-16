use crate::ai::{chatgpt_auth, ProviderKind};
use crate::{keychain, AppState};
use tauri::State;

use super::types::{
    AiApiKeyRequest, AiMethod, ApiKeyStatus, DeleteResponse, ErrorDetail, SetAiConnectionRequest,
    SetApiKeyResponse, UpdateSettingsRequest, UserSettingsResponse,
};

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<UserSettingsResponse, String> {
    load_settings_response(&state).await
}

async fn load_settings_response(
    state: &State<'_, AppState>,
) -> Result<UserSettingsResponse, String> {
    let db = &state.db;
    let settings = db.get_settings().await.map_err(|e| e.to_string())?;
    let providers = db
        .get_ai_provider_configs()
        .await
        .map_err(|e| e.to_string())?;
    let models = db
        .get_ai_model_profiles()
        .await
        .map_err(|e| e.to_string())?;
    Ok(UserSettingsResponse::from_parts(
        settings, providers, models,
    ))
}

#[tauri::command]
pub async fn update_settings(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    settings: UpdateSettingsRequest,
) -> Result<UserSettingsResponse, String> {
    let db = &state.db;
    let mut current = db.get_settings().await.map_err(|e| e.to_string())?;

    // Apply updates
    if let Some(v) = settings.max_history_count {
        current.max_history_count = v.clamp(10, 200);
    }
    if let Some(v) = settings.auto_detect_language {
        current.auto_detect_language = if v { 1 } else { 0 };
    }
    if let Some(v) = settings.double_press_interval {
        let interval = v.clamp(200, 1000);
        current.double_press_interval = interval;
        crate::hotkey::set_double_press_interval(interval as u64);
    }
    if let Some(v) = settings.translation_cache_days {
        current.translation_cache_days = v.clamp(1, 30);
    }
    if let Some(v) = settings.show_source_app {
        current.show_source_app = if v { 1 } else { 0 };
    }
    if let Some(v) = settings.popup_position {
        current.popup_position = v.clone();
    }
    if let Some(v) = settings.launch_at_login {
        #[cfg(desktop)]
        {
            use tauri_plugin_autostart::ManagerExt;

            let autolaunch = app.autolaunch();
            let result = if v {
                autolaunch.enable()
            } else {
                autolaunch.disable()
            };

            if let Err(err) = result {
                return Err(format!("Failed to apply launch-at-login setting: {}", err));
            }
        }

        current.launch_at_login = if v { 1 } else { 0 };
    }
    if let Some(v) = settings.paste_delay_ms {
        current.paste_delay_ms = v.clamp(50, 500);
    }
    db.update_settings(&current)
        .await
        .map_err(|e| e.to_string())?;

    load_settings_response(&state).await
}

#[tauri::command]
pub async fn set_ai_connection(
    state: State<'_, AppState>,
    request: SetAiConnectionRequest,
) -> Result<UserSettingsResponse, String> {
    state
        .db
        .set_ai_connection(
            &request.model_profile_id,
            matches!(request.method, AiMethod::ChatGpt),
        )
        .await?;
    load_settings_response(&state).await
}

#[tauri::command]
pub async fn needs_onboarding(state: State<'_, AppState>) -> Result<bool, String> {
    state.db.needs_onboarding().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn complete_onboarding(state: State<'_, AppState>) -> Result<(), String> {
    state
        .db
        .complete_onboarding()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_chatgpt_status() -> Result<chatgpt_auth::ChatGptStatus, String> {
    chatgpt_auth::status()
}

/// Opens the browser for "Sign in with ChatGPT" and waits for the result.
#[tauri::command]
pub async fn chatgpt_login() -> Result<chatgpt_auth::ChatGptStatus, String> {
    chatgpt_auth::login(crate::utils::streaming::anthropic_http_client().clone()).await
}

#[tauri::command]
pub async fn cancel_chatgpt_login() -> Result<(), String> {
    chatgpt_auth::cancel_login();
    Ok(())
}

#[tauri::command]
pub async fn chatgpt_logout() -> Result<chatgpt_auth::ChatGptStatus, String> {
    chatgpt_auth::logout(crate::utils::streaming::anthropic_http_client()).await?;
    chatgpt_auth::status()
}

#[tauri::command]
pub async fn open_api_key_page(request: AiApiKeyRequest) -> Result<(), String> {
    let page = match request.provider {
        ProviderKind::OpenAi => "https://platform.openai.com/api-keys",
        ProviderKind::Anthropic => "https://platform.claude.com/keys/api-keys",
        ProviderKind::Google => "https://aistudio.google.com/apikey",
    };
    open::that(page).map_err(|_| "브라우저에서 키 관리 페이지를 열 수 없습니다.".to_string())
}

#[tauri::command]
pub async fn get_ai_api_key(
    state: State<'_, AppState>,
    request: AiApiKeyRequest,
) -> Result<ApiKeyStatus, String> {
    let settings = state.db.get_settings().await.map_err(|e| e.to_string())?;
    let exists = keychain::provider_key(request.provider, &settings)?.is_some();
    Ok(ApiKeyStatus { exists })
}

#[tauri::command]
pub async fn set_ai_api_key(
    request: AiApiKeyRequest,
    api_key: String,
) -> Result<SetApiKeyResponse, String> {
    let api_key = api_key.trim().to_string();
    if !crate::database::Database::validate_api_key_format(&api_key) {
        return Ok(SetApiKeyResponse {
            success: false,
            error: Some(ErrorDetail {
                code: "INVALID_KEY".to_string(),
                message: "API 키의 길이와 공백을 확인해 주세요.".to_string(),
            }),
        });
    }

    keychain::store_ai_api_key(&request.provider.key_account(), &api_key)?;
    Ok(SetApiKeyResponse {
        success: true,
        error: None,
    })
}

#[tauri::command]
pub async fn delete_ai_api_key(
    state: State<'_, AppState>,
    request: AiApiKeyRequest,
) -> Result<DeleteResponse, String> {
    if request.provider == ProviderKind::Anthropic {
        let settings = state.db.get_settings().await.map_err(|e| e.to_string())?;
        if keychain::legacy_claude_allowed(&settings) {
            // A deleted key must not reappear via the old single-key fallback.
            keychain::delete_api_key_from_keychain()?;
            state.db.delete_api_key().await.map_err(|e| e.to_string())?;
        }
    }
    keychain::delete_ai_api_key(&request.provider.key_account())?;
    Ok(DeleteResponse {
        success: true,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_provider_accounts_are_exposed() {
        for id in ["openai", "anthropic", "google"] {
            let req = serde_json::from_value::<AiApiKeyRequest>(json!({"provider": id})).unwrap();
            assert_eq!(req.provider.key_account(), format!("provider:{id}"));
        }
        for payload in [
            json!({"provider":"custom"}),
            json!({"account":"custom-endpoint"}),
            json!({"provider":"openai","account":"other"}),
        ] {
            assert!(serde_json::from_value::<AiApiKeyRequest>(payload).is_err());
        }
        assert!(serde_json::from_value::<SetAiConnectionRequest>(json!({
            "method":"apiKey", "modelProfileId":"openai:gpt-6-luna", "baseUrl":"https://example.org"
        }))
        .is_err());
    }
}
