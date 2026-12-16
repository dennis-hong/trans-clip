// Keep legacy service name to preserve previously stored API keys.
const KEYCHAIN_SERVICE: &str = "com.transclip.app";
const KEYCHAIN_ACCOUNT: &str = "api_key";
const AI_PROVIDER_KEYCHAIN_SERVICE: &str = "trans-clip.ai-provider";

/// Store API key in macOS Keychain
pub fn store_api_key(api_key: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::set_generic_password;

        set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, api_key.as_bytes())
            .map_err(|e| format!("Failed to store API key in Keychain: {}", e))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = api_key;
        Err("Keychain is only supported on macOS".to_string())
    }
}

/// Retrieve API key from macOS Keychain
pub fn get_api_key_from_keychain() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::get_generic_password;

        match get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(bytes) => {
                let key = String::from_utf8(bytes.to_vec())
                    .map_err(|e| format!("Invalid UTF-8 in Keychain: {}", e))?;
                Ok(Some(key))
            }
            Err(e) => {
                // errSecItemNotFound = -25300
                if e.code() == -25300 {
                    Ok(None)
                } else {
                    Err(format!("Failed to read from Keychain: {}", e))
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(None)
    }
}

/// Delete API key from macOS Keychain
pub fn delete_api_key_from_keychain() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::delete_generic_password;

        match delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(()) => Ok(()),
            Err(e) => {
                // Ignore "item not found" errors
                if e.code() == -25300 {
                    Ok(())
                } else {
                    Err(format!("Failed to delete from Keychain: {}", e))
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

pub fn store_ai_api_key(account: &str, api_key: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::set_generic_password;

        set_generic_password(AI_PROVIDER_KEYCHAIN_SERVICE, account, api_key.as_bytes())
            .map_err(|e| format!("Failed to store provider API key in Keychain: {}", e))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        let _ = api_key;
        Err("Keychain is only supported on macOS".to_string())
    }
}

pub fn get_ai_api_key(account: &str) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::get_generic_password;

        match get_generic_password(AI_PROVIDER_KEYCHAIN_SERVICE, account) {
            Ok(bytes) => {
                let key = String::from_utf8(bytes.to_vec())
                    .map_err(|e| format!("Invalid UTF-8 in provider Keychain item: {}", e))?;
                Ok(Some(key))
            }
            Err(e) => {
                if e.code() == -25300 {
                    Ok(None)
                } else {
                    Err(format!(
                        "Failed to read provider API key from Keychain: {}",
                        e
                    ))
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        Ok(None)
    }
}

pub fn delete_ai_api_key(account: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::delete_generic_password;

        match delete_generic_password(AI_PROVIDER_KEYCHAIN_SERVICE, account) {
            Ok(()) => Ok(()),
            Err(e) => {
                if e.code() == -25300 {
                    Ok(())
                } else {
                    Err(format!(
                        "Failed to delete provider API key from Keychain: {}",
                        e
                    ))
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        Ok(())
    }
}

/// Migrate API key from SQLite to Keychain (for backward compatibility)
/// Returns true if migration occurred
pub async fn migrate_api_key_from_db(db: &crate::database::Database, legacy_key: &str) -> bool {
    // Check if key exists in Keychain already
    match get_api_key_from_keychain() {
        Ok(Some(_)) => return false, // Already in Keychain, no migration needed
        Ok(None) => {}
        Err(e) => {
            log::warn!("Keychain read failed during migration check: {}", e);
            return false;
        }
    }

    // Migrate to Keychain
    match store_api_key(legacy_key) {
        Ok(()) => {
            // Clear from SQLite after successful migration
            if let Err(e) = db.delete_api_key().await {
                log::warn!("Failed to clear API key from SQLite after migration: {}", e);
            }
            log::info!("API key migrated from SQLite to Keychain");
            true
        }
        Err(e) => {
            log::warn!("Failed to migrate API key to Keychain: {}", e);
            false
        }
    }
}

// Only the old direct Claude setup can use the original single-key account.
pub fn legacy_claude_allowed(settings: &crate::database::UserSettingsRow) -> bool {
    matches!(
        settings.anthropic_base_url.trim_end_matches('/'),
        "https://api.anthropic.com"
            | "https://api.anthropic.com/v1"
            | "https://api.anthropic.com/v1/messages"
    )
}

pub fn provider_key(
    kind: crate::ai::ProviderKind,
    settings: &crate::database::UserSettingsRow,
) -> Result<Option<String>, String> {
    let key = get_ai_api_key(&kind.key_account())?;
    if key.is_none()
        && kind == crate::ai::ProviderKind::Anthropic
        && legacy_claude_allowed(settings)
    {
        return Ok(get_api_key_from_keychain()?
            .or_else(|| settings.api_key.clone().filter(|k| !k.is_empty())));
    }
    Ok(key)
}
