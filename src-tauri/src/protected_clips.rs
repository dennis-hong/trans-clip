//! The renderer receives only a label. The authenticated ciphertext and keyed
//! deduplication index are local to this database. Key material lives in Keychain.
use crate::{database::Database, keychain};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    aead, hmac,
    rand::{SecureRandom, SystemRandom},
};
use zeroize::Zeroizing;

pub const STORE_ERROR: &str =
    "API 키를 암호화해 저장하지 못했습니다. 이 Mac의 키체인을 확인해 주세요.";
pub const READ_ERROR: &str = "보호된 기록을 열 수 없습니다. 이 Mac의 키체인을 확인해 주세요.";

// Protect the whole clip, including assignments, JSON and surrounding prose.
pub fn label(text: &str) -> Option<&'static str> {
    for token in text.split(|c: char| !c.is_ascii_alphanumeric() && !"-_.".contains(c)) {
        if token.len() < 20 {
            continue;
        }
        if token.starts_with("sk-ant-") {
            return Some("Claude API 키");
        }
        if token.starts_with("sk-") {
            return Some("OpenAI API 키");
        }
        if token.starts_with("AIza") || token.starts_with("AQ.") {
            return Some("Gemini API 키");
        }
    }
    None
}

pub(crate) struct Vault {
    cipher: aead::LessSafeKey,
    index: hmac::Key,
}

impl Vault {
    fn new(bytes: &[u8]) -> Result<Self, &'static str> {
        if bytes.len() != 64 {
            return Err(READ_ERROR);
        }
        let key =
            aead::UnboundKey::new(&aead::AES_256_GCM, &bytes[..32]).map_err(|_| READ_ERROR)?;
        Ok(Self {
            cipher: aead::LessSafeKey::new(key),
            index: hmac::Key::new(hmac::HMAC_SHA256, &bytes[32..]),
        })
    }

    fn fingerprint(&self, text: &str) -> Vec<u8> {
        hmac::sign(&self.index, text.as_bytes()).as_ref().to_vec()
    }

    fn seal(&self, id: &str, text: &str) -> Result<String, &'static str> {
        let mut iv = [0; aead::NONCE_LEN];
        SystemRandom::new().fill(&mut iv).map_err(|_| STORE_ERROR)?;
        let mut data = text.as_bytes().to_vec();
        self.cipher
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(iv),
                aead::Aad::from(id.as_bytes()),
                &mut data,
            )
            .map_err(|_| STORE_ERROR)?;
        Ok(format!(
            "v1:{}",
            STANDARD.encode([iv.as_slice(), &data].concat())
        ))
    }

    fn open(&self, id: &str, encoded: &str) -> Result<String, &'static str> {
        let mut data = Zeroizing::new(
            STANDARD
                .decode(encoded.strip_prefix("v1:").ok_or(READ_ERROR)?)
                .map_err(|_| READ_ERROR)?,
        );
        if data.len() < aead::NONCE_LEN {
            return Err(READ_ERROR);
        }
        let (iv, body) = data.split_at_mut(aead::NONCE_LEN);
        let nonce = aead::Nonce::try_assume_unique_for_key(iv).map_err(|_| READ_ERROR)?;
        let plain = self
            .cipher
            .open_in_place(nonce, aead::Aad::from(id.as_bytes()), body)
            .map_err(|_| READ_ERROR)?;
        String::from_utf8(plain.to_vec()).map_err(|_| READ_ERROR)
    }
}

impl Database {
    async fn history_vault(&self) -> Result<&Vault, &'static str> {
        self.vault.get_or_try_init(|| self.load_vault()).await
    }

    async fn load_vault(&self) -> Result<Vault, &'static str> {
        let account: Option<String> =
            sqlx::query_scalar("SELECT history_key_id FROM user_settings WHERE id='default'")
                .fetch_one(&self.pool)
                .await
                .map_err(|_| READ_ERROR)?;

        if let Some(account) = account {
            // Never replace a missing or inaccessible key for an existing vault.
            let raw = tokio::task::spawn_blocking(move || {
                keychain::get_ai_api_key(&format!("clips-v1:{account}"))
            })
            .await
            .map_err(|_| READ_ERROR)?
            .map_err(|_| READ_ERROR)?
            .ok_or(READ_ERROR)?;
            let raw = Zeroizing::new(raw);
            let bytes = Zeroizing::new(STANDARD.decode(raw.as_bytes()).map_err(|_| READ_ERROR)?);
            return Vault::new(&bytes);
        }

        let mut bytes = Zeroizing::new([0u8; 64]);
        SystemRandom::new()
            .fill(&mut *bytes)
            .map_err(|_| STORE_ERROR)?;
        let account = uuid::Uuid::new_v4().to_string();
        let name = format!("clips-v1:{account}");
        let encoded = Zeroizing::new(STANDARD.encode(bytes.as_slice()));
        tokio::task::spawn_blocking(move || keychain::store_ai_api_key(&name, &encoded))
            .await
            .map_err(|_| STORE_ERROR)?
            .map_err(|_| STORE_ERROR)?;
        let written = sqlx::query(
            "UPDATE user_settings SET history_key_id=? WHERE id='default' AND history_key_id IS NULL"
        )
        .bind(account)
        .execute(&self.pool)
        .await
        .map_err(|_| STORE_ERROR)?;
        if written.rows_affected() != 1 {
            return Err(STORE_ERROR);
        }
        Vault::new(&*bytes)
    }

    pub async fn capture_protected(
        &self,
        text: &str,
        label: &str,
        source: Option<String>,
        time: &str,
        dedup: bool,
    ) -> Result<String, &'static str> {
        let vault = self.history_vault().await?;
        let fingerprint = vault.fingerprint(text);
        if dedup {
            let found: Option<String> = sqlx::query_scalar(
                "UPDATE clipboard_items SET copied_at=? WHERE id=(
                   SELECT id FROM clipboard_items WHERE kind='secret' AND key_fingerprint=?
                   ORDER BY is_pinned DESC, copied_at DESC LIMIT 1
                 ) RETURNING id",
            )
            .bind(time)
            .bind(&fingerprint)
            .fetch_optional(&self.pool)
            .await
            .map_err(|_| STORE_ERROR)?;
            if let Some(id) = found {
                return Ok(id);
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let encrypted = vault.seal(&id, text)?;
        sqlx::query(
            "INSERT INTO clipboard_items(id,kind,content,content_preview,copied_at,source_app,key_fingerprint)
             VALUES(?,'secret',?,?,?,?,?)"
        )
            .bind(&id).bind(encrypted).bind(label).bind(time).bind(source).bind(fingerprint)
            .execute(&self.pool).await.map_err(|_|STORE_ERROR)?;
        Ok(id)
    }

    pub async fn protect_text(
        &self,
        id: &str,
        text: &str,
        label: &str,
    ) -> Result<(), &'static str> {
        let vault = self.history_vault().await?;
        let result = sqlx::query(
            "UPDATE clipboard_items SET kind='secret', content=?, content_preview=?, key_fingerprint=?,
             character_count=NULL, word_count=NULL WHERE id=? AND kind='text'"
        )
            .bind(vault.seal(id,text)?).bind(label).bind(vault.fingerprint(text)).bind(id)
            .execute(&self.pool).await.map_err(|_|STORE_ERROR)?;
        if result.rows_affected() != 1 {
            return Err(STORE_ERROR);
        }
        Ok(())
    }

    pub async fn protect_existing_clips(&self) -> Result<(), &'static str> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id,content FROM clipboard_items WHERE kind='text'
             AND (instr(content,'sk-') OR instr(content,'AIza') OR instr(content,'AQ.'))",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|_| STORE_ERROR)?;
        for (id, text) in rows {
            if let Some(name) = label(&text) {
                self.protect_text(&id, &text, name).await?;
            }
        }
        Ok(())
    }

    pub async fn open_protected_clip(&self, id: &str) -> Result<String, &'static str> {
        let encrypted: String =
            sqlx::query_scalar("SELECT content FROM clipboard_items WHERE id=? AND kind='secret'")
                .bind(id)
                .fetch_one(&self.pool)
                .await
                .map_err(|_| READ_ERROR)?;
        self.history_vault().await?.open(id, &encrypted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::types::ClipboardItemResponse;

    fn sample() -> String {
        format!("sk-proj-{}", "test_123".repeat(6))
    }

    #[test]
    fn recognizes_keys_in_text_and_authenticates_each_clip() {
        for prefix in ["sk-proj-", "sk-ant-", "AIza", "AQ."] {
            let key = format!("{prefix}{}", "test_key".repeat(5));
            assert!(label(&key).is_some());
            assert!(label(&format!("export KEY=\"{key}\"")).is_some());
        }
        assert!(label("sk-short").is_none());
        assert!(label("AIzaSyValidLookingGoogleKey").is_some());
        let vault = Vault::new(&[6; 64]).unwrap();
        let text = sample();
        let sealed = vault.seal("a", &text).unwrap();
        assert_ne!(vault.seal("a", &text).unwrap(), sealed);
        assert_eq!(vault.open("a", &sealed).unwrap(), text);
        assert!(vault.open("b", &sealed).is_err());
        assert!(vault.open("a", &sealed[..sealed.len() - 4]).is_err());
        assert!(Vault::new(&[7; 64]).unwrap().open("a", &sealed).is_err());
    }

    #[tokio::test]
    async fn encrypted_history_survives_restart_without_exposing_key_to_search_or_ipc() {
        let path =
            std::env::temp_dir().join(format!("transclip-protected-{}.db", uuid::Uuid::new_v4()));
        let db = Database::new(&path).await.unwrap();
        let text = sample();
        let name = label(&text).unwrap();
        let _ = db.vault.set(Vault::new(&[4; 64]).unwrap());
        let id = db
            .capture_protected(&text, name, None, "2026-01-01", true)
            .await
            .unwrap();
        assert_eq!(
            db.capture_protected(&text, name, None, "2026-01-02", true)
                .await
                .unwrap(),
            id
        );
        let saved = db.get_clipboard_item_by_id(&id).await.unwrap().unwrap();
        assert_eq!(saved.kind, "secret");
        assert!(!saved.content.contains(&text));
        assert!(!saved.content_preview.contains(&text));
        let ipc = serde_json::to_string(&ClipboardItemResponse::from(saved)).unwrap();
        assert!(!ipc.contains(&text) && !ipc.contains("v1:"));
        assert!(ipc.contains("••••"));
        assert_eq!(
            db.get_clipboard_history(20, 0, Some("test_123"), None)
                .await
                .unwrap()
                .1,
            0
        );
        assert_eq!(
            db.get_clipboard_history(20, 0, Some("API"), Some("text"))
                .await
                .unwrap()
                .1,
            1
        );
        assert!(db
            .get_settings()
            .await
            .unwrap()
            .allow_ai_request(&text)
            .is_err());
        db.toggle_pin_clipboard_item(&id).await.unwrap();
        db.pool.close().await;
        assert!(!std::fs::read(&path)
            .unwrap()
            .windows(text.len())
            .any(|w| w == text.as_bytes()));
        let db = Database::new(&path).await.unwrap();
        let _ = db.vault.set(Vault::new(&[4; 64]).unwrap());
        assert_eq!(db.open_protected_clip(&id).await.unwrap(), text);
        assert_eq!(
            db.get_clipboard_item_by_id(&id)
                .await
                .unwrap()
                .unwrap()
                .is_pinned,
            1
        );
        db.create_clipboard_item("old", &text, &text, 40, 1)
            .await
            .unwrap();
        db.protect_existing_clips().await.unwrap();
        assert_eq!(db.open_protected_clip("old").await.unwrap(), text);
        db.clear_all_clipboard_items().await.unwrap();
        assert!(db.open_protected_clip(&id).await.is_err());
        db.pool.close().await;
        let _ = std::fs::remove_file(path);
    }
}
