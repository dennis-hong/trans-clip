use crate::ai::{ApiInterface, AuthScheme, ProviderKind};
use sqlx::{sqlite::SqlitePoolOptions, Pool, Sqlite};
use std::path::Path;

const DEFAULT_PREFERRED_MODEL: &str = "claude-haiku-5-5";

// Keep the catalogue used for both seeding and selection in one place. Older
// user-defined profiles stay in the database but are never sent to providers.
const MODELS: &[(ProviderKind, &str, &str, i32)] = &[
    (
        ProviderKind::Anthropic,
        "claude-opus-5-5",
        "Claude Opus 5.5",
        10,
    ),
    (
        ProviderKind::Anthropic,
        "claude-sonnet-5-5",
        "Claude Sonnet 5.5",
        20,
    ),
    (
        ProviderKind::Anthropic,
        "claude-haiku-5-5",
        "Claude Haiku 5.5",
        30,
    ),
    (ProviderKind::OpenAi, "gpt-6.1-sol", "GPT-6.1 Sol", 100),
    (ProviderKind::OpenAi, "gpt-6-luna", "GPT-6 Luna", 110),
    (
        ProviderKind::Google,
        "gemini-3.1-pro-preview",
        "Gemini 3.1 Pro (Preview)",
        200,
    ),
    (
        ProviderKind::Google,
        "gemini-3.8-flash",
        "Gemini 3.8 Flash",
        210,
    ),
];

fn model_provider(profile: &str) -> Option<ProviderKind> {
    let (id, model) = profile.split_once(':')?;
    MODELS
        .iter()
        .find(|(kind, name, _, _)| kind.as_db_value() == id && *name == model)
        .map(|entry| entry.0)
}

/// Room for a full 10,000-character translation (thinking tokens count toward it too).
const DEFAULT_MAX_OUTPUT_TOKENS: i32 = 16384;
/// The previous hard-coded default, which truncated long translations.
const LEGACY_MAX_OUTPUT_TOKENS: i32 = 4096;
/// SQLite `PRAGMA user_version` value after the max-output-token migration has run.
const SCHEMA_VERSION_MAX_OUTPUT_TOKENS: i64 = 1;

/// Retired legacy `preferred_model` values and their latest replacements.
const RETIRED_ANTHROPIC_MODELS: [(&str, &str); 6] = [
    ("claude-opus-4-6", "claude-opus-5-5"),
    ("claude-opus-4-7", "claude-opus-5-5"),
    ("claude-opus-4-8", "claude-opus-5-5"),
    ("claude-sonnet-4-6", "claude-sonnet-5-5"),
    ("claude-sonnet-5", "claude-sonnet-5-5"),
    ("claude-haiku-4-5-20251001", "claude-haiku-5-5"),
];

/// Retired seeded model profiles as `((provider, model_id), (provider, model_id))`.
type ModelRef = (&'static str, &'static str);
const RETIRED_MODELS: [(ModelRef, ModelRef); 11] = [
    (
        ("anthropic", "claude-opus-4-6"),
        ("anthropic", "claude-opus-5-5"),
    ),
    (
        ("anthropic", "claude-opus-4-7"),
        ("anthropic", "claude-opus-5-5"),
    ),
    (
        ("anthropic", "claude-opus-4-8"),
        ("anthropic", "claude-opus-5-5"),
    ),
    (
        ("anthropic", "claude-sonnet-4-6"),
        ("anthropic", "claude-sonnet-5-5"),
    ),
    (
        ("anthropic", "claude-sonnet-5"),
        ("anthropic", "claude-sonnet-5-5"),
    ),
    (
        ("anthropic", "claude-haiku-4-5-20251001"),
        ("anthropic", "claude-haiku-5-5"),
    ),
    (("openai", "gpt-5.5"), ("openai", "gpt-6.1-sol")),
    (("openai", "gpt-5.4-mini"), ("openai", "gpt-6-luna")),
    (
        ("google", "gemini-2.5-pro"),
        ("google", "gemini-3.1-pro-preview"),
    ),
    (
        ("google", "gemini-2.5-flash"),
        ("google", "gemini-3.8-flash"),
    ),
    (
        ("google", "gemini-2.0-flash"),
        ("google", "gemini-3.8-flash"),
    ),
];

pub struct Database {
    pub pool: Pool<Sqlite>,
    pub(crate) vault: tokio::sync::OnceCell<crate::protected_clips::Vault>,
}

fn is_duplicate_column_error(err: &sqlx::Error, column_name: &str) -> bool {
    match err {
        sqlx::Error::Database(db_err) => db_err
            .message()
            .contains(&format!("duplicate column name: {}", column_name)),
        _ => false,
    }
}

impl Database {
    pub async fn new(path: &Path) -> Result<Self, sqlx::Error> {
        let db_url = format!("sqlite:{}?mode=rwc", path.display());

        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .after_connect(|conn, _| {
                Box::pin(async move {
                    sqlx::query("PRAGMA secure_delete = ON")
                        .execute(&mut *conn)
                        .await?;
                    sqlx::query("PRAGMA foreign_keys = ON")
                        .execute(conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(&db_url)
            .await?;

        let db = Self {
            pool,
            vault: Default::default(),
        };
        db.run_migrations().await?;
        db.ensure_default_settings().await?;
        db.ensure_ai_provider_defaults().await?;

        Ok(db)
    }

    async fn run_migrations(&self) -> Result<(), sqlx::Error> {
        // Create clipboard_items table
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS clipboard_items (
                id TEXT PRIMARY KEY,
                content TEXT NOT NULL,
                content_preview TEXT NOT NULL,
                copied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                source_app TEXT,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                character_count INTEGER,
                word_count INTEGER
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Create indexes for clipboard_items
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_clipboard_copied_at ON clipboard_items(copied_at DESC)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_clipboard_content ON clipboard_items(content)")
            .execute(&self.pool)
            .await?;

        // Check if glossary_entries table exists with old schema and migrate if needed
        // This must happen BEFORE creating the new table or indexes
        let table_exists: Option<(String,)> = sqlx::query_as(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='glossary_entries'",
        )
        .fetch_optional(&self.pool)
        .await?;

        if table_exists.is_some() {
            // Table exists - check if it needs migration
            if let Err(err) = self.migrate_glossary_schema().await {
                log::error!("Failed to migrate glossary schema: {}", err);
                return Err(err);
            }
        }

        // Create glossary_entries table (keyword + description format for LLM context)
        // This will only create if it doesn't exist (after migration or on fresh install)
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS glossary_entries (
                id TEXT PRIMARY KEY,
                keyword TEXT NOT NULL UNIQUE,
                description TEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                usage_count INTEGER NOT NULL DEFAULT 0
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Create index for glossary_entries keyword search
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_glossary_keyword ON glossary_entries(keyword)")
            .execute(&self.pool)
            .await?;

        // Create translations table (cache)
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS translations (
                id TEXT PRIMARY KEY,
                source_text TEXT NOT NULL,
                translated_text TEXT NOT NULL,
                source_language TEXT NOT NULL CHECK(source_language IN ('ko', 'en')),
                target_language TEXT NOT NULL CHECK(target_language IN ('ko', 'en')),
                model TEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                glossary_used TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Create index for translations lookup
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_translation_lookup ON translations(source_text, source_language, target_language)",
        )
        .execute(&self.pool)
        .await?;

        // Create user_settings table
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS user_settings (
                id TEXT PRIMARY KEY DEFAULT 'default',
                max_history_count INTEGER NOT NULL DEFAULT 50,
                preferred_model TEXT NOT NULL DEFAULT 'claude-haiku-5-5',
                auto_detect_language INTEGER NOT NULL DEFAULT 1,
                double_press_interval INTEGER NOT NULL DEFAULT 500,
                translation_cache_days INTEGER NOT NULL DEFAULT 7,
                show_source_app INTEGER NOT NULL DEFAULT 1,
                popup_position TEXT NOT NULL DEFAULT 'cursor',
                launch_at_login INTEGER NOT NULL DEFAULT 0,
                paste_delay_ms INTEGER NOT NULL DEFAULT 150,
                anthropic_base_url TEXT NOT NULL DEFAULT 'https://api.anthropic.com',
                preferred_model_profile_id TEXT,
                api_key TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Existing text history and user settings are preserved across upgrades.
        for (statement, column) in [
            ("ALTER TABLE clipboard_items ADD COLUMN key_fingerprint BLOB", "key_fingerprint"),
            ("ALTER TABLE user_settings ADD COLUMN last_app_version TEXT DEFAULT 'legacy'", "last_app_version"),
            ("ALTER TABLE user_settings ADD COLUMN history_key_id TEXT", "history_key_id"),
            ("ALTER TABLE user_settings ADD COLUMN needs_ai_reconnect INTEGER NOT NULL DEFAULT 0", "needs_ai_reconnect"),
            // Existing installations have already completed setup.
            (
                "ALTER TABLE user_settings ADD COLUMN onboarding_completed INTEGER NOT NULL DEFAULT 1",
                "onboarding_completed",
            ),
            (
                "ALTER TABLE user_settings ADD COLUMN capture_images INTEGER NOT NULL DEFAULT 1",
                "capture_images",
            ),
            (
                "ALTER TABLE clipboard_items ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'",
                "kind",
            ),
        ] {
            if let Err(err) = sqlx::query(statement).execute(&self.pool).await {
                if !is_duplicate_column_error(&err, column) {
                    return Err(err);
                }
            }
        }
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_clipboard_secret ON clipboard_items(key_fingerprint)
             WHERE kind = 'secret'",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS clipboard_images (
            clip_id TEXT PRIMARY KEY REFERENCES clipboard_items(id) ON DELETE CASCADE,
            width INTEGER NOT NULL, height INTEGER NOT NULL, pixel_hash BLOB NOT NULL,
            png BLOB NOT NULL, thumbnail BLOB NOT NULL,
            UNIQUE(width, height, pixel_hash)
        )",
        )
        .execute(&self.pool)
        .await?;

        match sqlx::query("ALTER TABLE user_settings ADD COLUMN api_key TEXT")
            .execute(&self.pool)
            .await
        {
            Ok(_) => {}
            Err(err) if is_duplicate_column_error(&err, "api_key") => {
                log::debug!("Skipping api_key migration: column already exists");
            }
            Err(err) => return Err(err),
        }

        // Migration: add anthropic_base_url column if it doesn't exist
        match sqlx::query(
            "ALTER TABLE user_settings ADD COLUMN anthropic_base_url TEXT NOT NULL DEFAULT 'https://api.anthropic.com'",
        )
        .execute(&self.pool)
        .await
        {
            Ok(_) => {}
            Err(err) if is_duplicate_column_error(&err, "anthropic_base_url") => {
                log::debug!("Skipping anthropic_base_url migration: column already exists");
            }
            Err(err) => return Err(err),
        }

        // Migration: add paste_delay_ms column if it doesn't exist
        match sqlx::query(
            "ALTER TABLE user_settings ADD COLUMN paste_delay_ms INTEGER NOT NULL DEFAULT 150",
        )
        .execute(&self.pool)
        .await
        {
            Ok(_) => {}
            Err(err) if is_duplicate_column_error(&err, "paste_delay_ms") => {
                log::debug!("Skipping paste_delay_ms migration: column already exists");
            }
            Err(err) => return Err(err),
        }

        match sqlx::query("ALTER TABLE user_settings ADD COLUMN preferred_model_profile_id TEXT")
            .execute(&self.pool)
            .await
        {
            Ok(_) => {}
            Err(err) if is_duplicate_column_error(&err, "preferred_model_profile_id") => {
                log::debug!("Skipping preferred_model_profile_id migration: column already exists");
            }
            Err(err) => return Err(err),
        }

        for (column, ddl) in [
            (
                "model_profile_id",
                "ALTER TABLE translations ADD COLUMN model_profile_id TEXT",
            ),
            (
                "provider_kind",
                "ALTER TABLE translations ADD COLUMN provider_kind TEXT",
            ),
            (
                "provider_config_id",
                "ALTER TABLE translations ADD COLUMN provider_config_id TEXT",
            ),
            (
                "endpoint_mode",
                "ALTER TABLE translations ADD COLUMN endpoint_mode TEXT",
            ),
        ] {
            match sqlx::query(ddl).execute(&self.pool).await {
                Ok(_) => {}
                Err(err) if is_duplicate_column_error(&err, column) => {
                    log::debug!(
                        "Skipping translations {} migration: column already exists",
                        column
                    );
                }
                Err(err) => return Err(err),
            }
        }

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS ai_provider_configs (
                id TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                provider_kind TEXT NOT NULL,
                endpoint_mode TEXT NOT NULL DEFAULT 'public',
                base_url TEXT NOT NULL,
                auth_scheme TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS ai_model_profiles (
                id TEXT PRIMARY KEY,
                provider_config_id TEXT NOT NULL,
                display_name TEXT NOT NULL,
                model_id TEXT NOT NULL,
                api_interface TEXT NOT NULL,
                supports_streaming INTEGER NOT NULL DEFAULT 1,
                max_output_tokens INTEGER NOT NULL DEFAULT 16384,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(provider_config_id) REFERENCES ai_provider_configs(id)
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Migration: replace retired seeded models with the latest model in the same line.
        for (old_model, new_model) in RETIRED_ANTHROPIC_MODELS {
            sqlx::query("UPDATE user_settings SET preferred_model = ? WHERE preferred_model = ?")
                .bind(new_model)
                .bind(old_model)
                .execute(&self.pool)
                .await?;
        }

        for (old_model, new_model) in RETIRED_MODELS {
            let old_profile_id = format!("{}:{}", old_model.0, old_model.1);
            let new_profile_id = format!("{}:{}", new_model.0, new_model.1);

            sqlx::query(
                "UPDATE user_settings SET preferred_model_profile_id = ? WHERE preferred_model_profile_id = ?",
            )
            .bind(&new_profile_id)
            .bind(&old_profile_id)
            .execute(&self.pool)
            .await?;

            sqlx::query("DELETE FROM ai_model_profiles WHERE id = ? AND model_id = ?")
                .bind(&old_profile_id)
                .bind(old_model.1)
                .execute(&self.pool)
                .await?;
        }

        // Migration: add updated_at column to clipboard_items if it doesn't exist
        match sqlx::query("ALTER TABLE clipboard_items ADD COLUMN updated_at DATETIME")
            .execute(&self.pool)
            .await
        {
            Ok(_) => {}
            Err(err) if is_duplicate_column_error(&err, "updated_at") => {
                log::debug!("Skipping updated_at migration: column already exists");
            }
            Err(err) => return Err(err),
        }

        // Create monitor_window_sizes table for per-monitor adaptive window sizing
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS monitor_window_sizes (
                monitor_key TEXT PRIMARY KEY,
                window_width INTEGER NOT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    async fn ensure_default_settings(&self) -> Result<(), sqlx::Error> {
        // Older schemas default capture_images to 0. Set it explicitly for new rows only.
        sqlx::query(
            r#"
            INSERT OR IGNORE INTO user_settings (id, preferred_model, onboarding_completed, last_app_version, capture_images)
            VALUES ('default', ?, 0, NULL, 1)
            "#,
        )
        .bind(DEFAULT_PREFERRED_MODEL)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    // A newly installed app has NULL. An existing version without this column
    // gets the migration default, including releases predating the updater UI.
    pub async fn record_launch(&self, version: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let previous: Option<String> =
            sqlx::query_scalar("SELECT last_app_version FROM user_settings WHERE id='default'")
                .fetch_one(&mut *tx)
                .await?;
        sqlx::query("UPDATE user_settings SET last_app_version=? WHERE id='default'")
            .bind(version)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(previous.is_some_and(|old| old != version))
    }

    pub async fn needs_onboarding(&self) -> Result<bool, sqlx::Error> {
        sqlx::query_scalar(
            "SELECT onboarding_completed = 0 FROM user_settings WHERE id = 'default'",
        )
        .fetch_one(&self.pool)
        .await
    }

    pub async fn complete_onboarding(&self) -> Result<(), sqlx::Error> {
        sqlx::query("UPDATE user_settings SET onboarding_completed = 1 WHERE id = 'default'")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn ensure_ai_provider_defaults(&self) -> Result<(), sqlx::Error> {
        // Persist the decision before normalizing old routes. A provider key may
        // already be stored, but only an explicit selection can change recipients.
        sqlx::query("UPDATE user_settings SET needs_ai_reconnect=1 WHERE id='default' AND (
            EXISTS (SELECT 1 FROM ai_provider_configs WHERE id IN ('openai','anthropic','google')
                AND (endpoint_mode!='public' OR
                     (id='openai' AND base_url!=?1) OR (id='anthropic' AND base_url!=?2)
                     OR (id='google' AND base_url!=?3)))
            OR (NOT EXISTS (SELECT 1 FROM ai_provider_configs WHERE id='anthropic')
                AND rtrim(anthropic_base_url, '/') NOT IN ('https://api.anthropic.com','https://api.anthropic.com/v1','https://api.anthropic.com/v1/messages'))
        )")
        .bind(ProviderKind::OpenAi.default_base_url())
        .bind(ProviderKind::Anthropic.default_base_url())
        .bind(ProviderKind::Google.default_base_url())
        .execute(&self.pool).await?;

        for (kind, label) in [
            (ProviderKind::OpenAi, "OpenAI"),
            (ProviderKind::Anthropic, "Claude"),
            (ProviderKind::Google, "Gemini"),
        ] {
            self.ensure_provider_config(kind, label).await?;
        }

        for &(kind, model, name, order) in MODELS {
            let provider = kind.as_db_value();
            self.ensure_model_profile(
                &format!("{provider}:{model}"),
                provider,
                name,
                model,
                kind.default_api_interface(),
                order,
            )
            .await?;
        }

        let settings = self.get_settings().await?;
        if settings
            .preferred_model_profile_id
            .as_deref()
            .and_then(model_provider)
            .is_none()
        {
            let mut preferred_profile_id = format!("anthropic:{}", settings.preferred_model);
            if model_provider(&preferred_profile_id).is_none() {
                preferred_profile_id = format!("anthropic:{DEFAULT_PREFERRED_MODEL}");
            }
            sqlx::query(
                "UPDATE user_settings SET preferred_model_profile_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 'default'",
            )
            .bind(preferred_profile_id)
            .execute(&self.pool)
            .await?;
        }

        self.raise_legacy_max_output_tokens().await?;

        Ok(())
    }

    /// One-shot migration: profiles created with the old 4096 default cut long
    /// translations short. Guarded by `user_version` so a value the user picks in
    /// settings later is never overwritten again.
    async fn raise_legacy_max_output_tokens(&self) -> Result<(), sqlx::Error> {
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&self.pool)
            .await?;
        if version >= SCHEMA_VERSION_MAX_OUTPUT_TOKENS {
            return Ok(());
        }

        sqlx::query(
            "UPDATE ai_model_profiles SET max_output_tokens = ? WHERE max_output_tokens = ?",
        )
        .bind(DEFAULT_MAX_OUTPUT_TOKENS)
        .bind(LEGACY_MAX_OUTPUT_TOKENS)
        .execute(&self.pool)
        .await?;
        // PRAGMA does not accept bound parameters.
        sqlx::query(&format!(
            "PRAGMA user_version = {SCHEMA_VERSION_MAX_OUTPUT_TOKENS}"
        ))
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    async fn ensure_provider_config(
        &self,
        provider_kind: ProviderKind,
        display_name: &str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO ai_provider_configs
                (id, display_name, provider_kind, endpoint_mode, base_url, auth_scheme, enabled)
            VALUES (?, ?, ?, 'public', ?, ?, 1)
            ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name,
                provider_kind = excluded.provider_kind, endpoint_mode = 'public',
                base_url = excluded.base_url, enabled = 1,
                auth_scheme = CASE WHEN excluded.id = 'openai' AND ai_provider_configs.auth_scheme = 'chatgpt_oauth'
                    THEN 'chatgpt_oauth' ELSE excluded.auth_scheme END
            "#,
        )
        .bind(provider_kind.as_db_value())
        .bind(display_name)
        .bind(provider_kind.as_db_value())
        .bind(provider_kind.default_base_url())
        .bind(provider_kind.default_auth_scheme().as_db_value())
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    async fn ensure_model_profile(
        &self,
        id: &str,
        provider_config_id: &str,
        display_name: &str,
        model_id: &str,
        api_interface: ApiInterface,
        sort_order: i32,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO ai_model_profiles
                (id, provider_config_id, display_name, model_id, api_interface, supports_streaming, max_output_tokens, sort_order)
            VALUES (?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT(id) DO UPDATE SET provider_config_id = excluded.provider_config_id,
                model_id = excluded.model_id, display_name = excluded.display_name,
                api_interface = excluded.api_interface, supports_streaming = 1
            "#,
        )
        .bind(id)
        .bind(provider_config_id)
        .bind(display_name)
        .bind(model_id)
        .bind(api_interface.as_db_value())
        .bind(DEFAULT_MAX_OUTPUT_TOKENS)
        .bind(sort_order)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    // ============================================
    // Clipboard Operations
    // ============================================

    pub async fn get_clipboard_history(
        &self,
        limit: i32,
        offset: i32,
        search_query: Option<&str>,
        kind: Option<&str>,
    ) -> Result<(Vec<ClipboardItemRow>, i64), sqlx::Error> {
        let filter = "FROM clipboard_items c LEFT JOIN clipboard_images i ON c.id = i.clip_id
            WHERE (?1 IS NULL OR c.kind = ?1 OR (?1='text' AND c.kind='secret')) AND (?2 IS NULL OR
                CASE WHEN c.kind = 'text' THEN c.content
                     WHEN c.kind = 'secret' THEN c.content_preview || ' ' || COALESCE(c.source_app, '')
                     ELSE COALESCE(c.source_app, '') || ' ' || i.width || '×' || i.height END LIKE ?2)";
        let query = search_query.map(|q| format!("%{q}%"));
        let mut tx = self.pool.begin().await?;
        let items = sqlx::query_as::<_, ClipboardItemRow>(&format!(
            "SELECT c.*, i.width, i.height, length(i.png) AS image_size {filter}
             ORDER BY c.is_pinned DESC, c.copied_at DESC, c.id DESC LIMIT ?3 OFFSET ?4"
        ))
        .bind(kind)
        .bind(&query)
        .bind(limit)
        .bind(offset)
        .fetch_all(&mut *tx)
        .await?;
        let total = sqlx::query_scalar(&format!("SELECT COUNT(*) {filter}"))
            .bind(kind)
            .bind(query)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok((items, total))
    }

    pub async fn insert_clipboard_item(&self, item: &ClipboardItemRow) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO clipboard_items (id, content, content_preview, copied_at, source_app, is_pinned, character_count, word_count)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(&item.id)
        .bind(&item.content)
        .bind(&item.content_preview)
        .bind(&item.copied_at)
        .bind(&item.source_app)
        .bind(item.is_pinned)
        .bind(item.character_count)
        .bind(item.word_count)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn delete_clipboard_item(&self, id: &str) -> Result<bool, sqlx::Error> {
        let result = sqlx::query("DELETE FROM clipboard_items WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;

        Ok(result.rows_affected() > 0)
    }

    /// Delete all clipboard items (clear history)
    pub async fn clear_all_clipboard_items(&self) -> Result<i64, sqlx::Error> {
        let result = sqlx::query("DELETE FROM clipboard_items")
            .execute(&self.pool)
            .await?;

        Ok(result.rows_affected() as i64)
    }

    pub async fn toggle_pin_clipboard_item(&self, id: &str) -> Result<Option<bool>, sqlx::Error> {
        let row: Option<(i32,)> =
            sqlx::query_as("SELECT is_pinned FROM clipboard_items WHERE id = ?")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;

        if let Some((current_pinned,)) = row {
            let new_pinned = if current_pinned == 0 { 1 } else { 0 };
            sqlx::query("UPDATE clipboard_items SET is_pinned = ? WHERE id = ?")
                .bind(new_pinned)
                .bind(id)
                .execute(&self.pool)
                .await?;
            Ok(Some(new_pinned == 1))
        } else {
            Ok(None)
        }
    }

    pub async fn cleanup_old_clipboard_items(&self, max_count: i32) -> Result<(), sqlx::Error> {
        // Get the count of pinned items (these are always preserved)
        let pinned_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM clipboard_items WHERE is_pinned = 1")
                .fetch_one(&self.pool)
                .await?;

        // Calculate how many non-pinned items we can keep
        // Total slots = max_count, pinned items take priority
        let non_pinned_slots = std::cmp::max(0, max_count as i64 - pinned_count.0) as i32;

        // Delete oldest non-pinned items if count exceeds available slots
        sqlx::query(
            r#"
            DELETE FROM clipboard_items
            WHERE id IN (
                SELECT id FROM clipboard_items
                WHERE is_pinned = 0
                ORDER BY copied_at DESC, id DESC
                LIMIT -1 OFFSET ?
            )
            "#,
        )
        .bind(non_pinned_slots)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    /// Find a clipboard item by its content (for deduplication)
    pub async fn find_clipboard_item_by_content(
        &self,
        content: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(String,)> = sqlx::query_as(
            "SELECT id FROM clipboard_items WHERE kind = 'text' AND content = ? LIMIT 1",
        )
        .bind(content)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|(id,)| id))
    }

    /// Update the timestamp of an existing clipboard item (move to top)
    pub async fn update_clipboard_item_timestamp(&self, id: &str) -> Result<(), sqlx::Error> {
        sqlx::query("UPDATE clipboard_items SET copied_at = ?2 WHERE id = ?1")
            .bind(id)
            .bind(chrono::Utc::now().to_rfc3339())
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    /// Create a new clipboard item (for manual creation)
    pub async fn create_clipboard_item(
        &self,
        id: &str,
        content: &str,
        content_preview: &str,
        character_count: i32,
        word_count: i32,
    ) -> Result<ClipboardItemRow, sqlx::Error> {
        let now = chrono::Utc::now().to_rfc3339();

        sqlx::query(
            r#"
            INSERT INTO clipboard_items (id, content, content_preview, copied_at, source_app, is_pinned, character_count, word_count, updated_at)
            VALUES (?, ?, ?, ?, NULL, 0, ?, ?, NULL)
            "#,
        )
        .bind(id)
        .bind(content)
        .bind(content_preview)
        .bind(&now)
        .bind(character_count)
        .bind(word_count)
        .execute(&self.pool)
        .await?;

        // Return the created item
        self.get_clipboard_item_by_id(id)
            .await?
            .ok_or_else(|| sqlx::Error::RowNotFound)
    }

    /// Update the content of an existing clipboard item
    pub async fn update_clipboard_item_content(
        &self,
        id: &str,
        content: &str,
        content_preview: &str,
        character_count: i32,
        word_count: i32,
    ) -> Result<Option<ClipboardItemRow>, sqlx::Error> {
        let result = sqlx::query(
            r#"
            UPDATE clipboard_items
            SET content = ?, content_preview = ?, character_count = ?, word_count = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND kind = 'text'
            "#,
        )
        .bind(content)
        .bind(content_preview)
        .bind(character_count)
        .bind(word_count)
        .bind(id)
        .execute(&self.pool)
        .await?;

        if result.rows_affected() > 0 {
            self.get_clipboard_item_by_id(id).await
        } else {
            Ok(None)
        }
    }

    /// Get a single clipboard item by ID
    pub async fn get_clipboard_item_by_id(
        &self,
        id: &str,
    ) -> Result<Option<ClipboardItemRow>, sqlx::Error> {
        sqlx::query_as::<_, ClipboardItemRow>(
            r#"
            SELECT c.*, i.width, i.height, length(i.png) AS image_size
            FROM clipboard_items c LEFT JOIN clipboard_images i ON c.id = i.clip_id
            WHERE c.id = ?
            "#,
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
    }

    // ============================================
    // Glossary Operations
    // ============================================

    /// Migrate from old glossary schema (sourceText/targetText/languages) to new (keyword/description)
    async fn migrate_glossary_schema(&self) -> Result<(), sqlx::Error> {
        // Check if old columns exist
        let has_old_schema: Option<(String,)> = sqlx::query_as(
            "SELECT name FROM pragma_table_info('glossary_entries') WHERE name = 'source_text'",
        )
        .fetch_optional(&self.pool)
        .await?;

        if has_old_schema.is_some() {
            // Old schema exists, need to migrate
            // Create new table with new schema
            sqlx::query(
                r#"
                CREATE TABLE IF NOT EXISTS glossary_entries_new (
                    id TEXT PRIMARY KEY,
                    keyword TEXT NOT NULL UNIQUE,
                    description TEXT NOT NULL,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    usage_count INTEGER NOT NULL DEFAULT 0
                )
                "#,
            )
            .execute(&self.pool)
            .await?;

            // Migrate data: combine source_text as keyword, and create description from target_text + note
            sqlx::query(
                r#"
                INSERT OR IGNORE INTO glossary_entries_new (id, keyword, description, created_at, updated_at, usage_count)
                SELECT 
                    id, 
                    source_text, 
                    CASE 
                        WHEN note IS NOT NULL AND note != '' 
                        THEN target_text || ' - ' || note
                        ELSE target_text
                    END,
                    created_at, 
                    updated_at, 
                    usage_count
                FROM glossary_entries
                "#,
            )
            .execute(&self.pool)
            .await?;

            // Drop old table and rename new
            sqlx::query("DROP TABLE glossary_entries")
                .execute(&self.pool)
                .await?;

            sqlx::query("ALTER TABLE glossary_entries_new RENAME TO glossary_entries")
                .execute(&self.pool)
                .await?;

            // Recreate index
            sqlx::query(
                "CREATE INDEX IF NOT EXISTS idx_glossary_keyword ON glossary_entries(keyword)",
            )
            .execute(&self.pool)
            .await?;
        }

        Ok(())
    }

    pub async fn get_glossary_entries(
        &self,
        search_query: Option<&str>,
        sort_by: &str,
        sort_order: &str,
    ) -> Result<Vec<GlossaryEntryRow>, sqlx::Error> {
        // Whitelist-validated ORDER BY to prevent SQL injection
        let column = match sort_by {
            "usageCount" => "usage_count",
            "createdAt" => "created_at",
            "keyword" => "keyword",
            other => {
                log::warn!("Invalid sort_by value '{}', defaulting to 'keyword'", other);
                "keyword"
            }
        };
        let direction = match sort_order {
            "desc" | "DESC" => "DESC",
            _ => "ASC",
        };
        let order_clause = format!("{} {}", column, direction);

        let entries = if let Some(query) = search_query {
            let search_pattern = format!("%{}%", query);
            sqlx::query_as::<_, GlossaryEntryRow>(&format!(
                r#"
                SELECT id, keyword, description, created_at, updated_at, usage_count
                FROM glossary_entries
                WHERE keyword LIKE ? OR description LIKE ?
                ORDER BY {}
                "#,
                order_clause
            ))
            .bind(&search_pattern)
            .bind(&search_pattern)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query_as::<_, GlossaryEntryRow>(&format!(
                r#"
                SELECT id, keyword, description, created_at, updated_at, usage_count
                FROM glossary_entries
                ORDER BY {}
                "#,
                order_clause
            ))
            .fetch_all(&self.pool)
            .await?
        };

        Ok(entries)
    }

    pub async fn insert_glossary_entry(&self, entry: &GlossaryEntryRow) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO glossary_entries (id, keyword, description, created_at, updated_at, usage_count)
            VALUES (?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(&entry.id)
        .bind(&entry.keyword)
        .bind(&entry.description)
        .bind(&entry.created_at)
        .bind(&entry.updated_at)
        .bind(entry.usage_count)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn upsert_glossary_entry(
        &self,
        keyword: &str,
        description: &str,
    ) -> Result<(), sqlx::Error> {
        let now = chrono::Utc::now().to_rfc3339();
        let id = uuid::Uuid::new_v4().to_string();

        sqlx::query(
            r#"
            INSERT INTO glossary_entries (id, keyword, description, created_at, updated_at, usage_count)
            VALUES (?, ?, ?, ?, ?, 0)
            ON CONFLICT(keyword) DO UPDATE SET
                description = excluded.description,
                updated_at = CURRENT_TIMESTAMP
            "#,
        )
        .bind(&id)
        .bind(keyword)
        .bind(description)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn update_glossary_entry(
        &self,
        id: &str,
        keyword: Option<&str>,
        description: Option<&str>,
    ) -> Result<Option<GlossaryEntryRow>, sqlx::Error> {
        if let Some(kw) = keyword {
            sqlx::query("UPDATE glossary_entries SET keyword = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                .bind(kw)
                .bind(id)
                .execute(&self.pool)
                .await?;
        }

        if let Some(desc) = description {
            sqlx::query(
                "UPDATE glossary_entries SET description = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            )
            .bind(desc)
            .bind(id)
            .execute(&self.pool)
            .await?;
        }

        let entry = sqlx::query_as::<_, GlossaryEntryRow>(
            "SELECT id, keyword, description, created_at, updated_at, usage_count FROM glossary_entries WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(entry)
    }

    pub async fn delete_glossary_entry(&self, id: &str) -> Result<bool, sqlx::Error> {
        let result = sqlx::query("DELETE FROM glossary_entries WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;

        Ok(result.rows_affected() > 0)
    }

    /// Find glossary entries whose keywords appear in the given text
    /// This is language-agnostic - LLM will use the descriptions to translate appropriately
    pub async fn find_glossary_matches(
        &self,
        text: &str,
    ) -> Result<Vec<GlossaryEntryRow>, sqlx::Error> {
        // Find all glossary entries where keyword appears in the source text (case-insensitive)
        let text_lower = text.to_lowercase();
        sqlx::query_as::<_, GlossaryEntryRow>(
            r#"
            SELECT id, keyword, description, created_at, updated_at, usage_count
            FROM glossary_entries
            WHERE LOWER(?) LIKE '%' || LOWER(keyword) || '%'
            "#,
        )
        .bind(&text_lower)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn increment_glossary_usage(&self, ids: &[String]) -> Result<(), sqlx::Error> {
        for id in ids {
            sqlx::query("UPDATE glossary_entries SET usage_count = usage_count + 1 WHERE id = ?")
                .bind(id)
                .execute(&self.pool)
                .await?;
        }
        Ok(())
    }

    // ============================================
    // Translation Cache Operations
    // ============================================

    pub async fn find_cached_translation(
        &self,
        source_text: &str,
        source_language: &str,
        target_language: &str,
        model_profile_id: Option<&str>,
        cache_days: i32,
    ) -> Result<Option<TranslationRow>, sqlx::Error> {
        if let Some(model_profile_id) = model_profile_id {
            sqlx::query_as::<_, TranslationRow>(
                r#"
            SELECT id, source_text, translated_text, source_language, target_language, model, created_at, glossary_used, input_tokens, output_tokens,
                   model_profile_id, provider_kind, provider_config_id, endpoint_mode
            FROM translations
            WHERE source_text = ? AND source_language = ? AND target_language = ?
              AND model_profile_id = ?
              AND created_at > datetime('now', ? || ' days')
            ORDER BY created_at DESC
            LIMIT 1
            "#,
            )
            .bind(source_text)
            .bind(source_language)
            .bind(target_language)
            .bind(model_profile_id)
            .bind(-cache_days)
            .fetch_optional(&self.pool)
            .await
        } else {
            sqlx::query_as::<_, TranslationRow>(
                r#"
            SELECT id, source_text, translated_text, source_language, target_language, model, created_at, glossary_used, input_tokens, output_tokens,
                   model_profile_id, provider_kind, provider_config_id, endpoint_mode
            FROM translations
            WHERE source_text = ? AND source_language = ? AND target_language = ?
              AND model_profile_id IS NULL
              AND created_at > datetime('now', ? || ' days')
            ORDER BY created_at DESC
            LIMIT 1
            "#,
            )
            .bind(source_text)
            .bind(source_language)
            .bind(target_language)
            .bind(-cache_days)
            .fetch_optional(&self.pool)
            .await
        }
    }

    pub async fn insert_translation(
        &self,
        translation: &TranslationRow,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO translations (
                id, source_text, translated_text, source_language, target_language, model,
                created_at, glossary_used, input_tokens, output_tokens,
                model_profile_id, provider_kind, provider_config_id, endpoint_mode
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(&translation.id)
        .bind(&translation.source_text)
        .bind(&translation.translated_text)
        .bind(&translation.source_language)
        .bind(&translation.target_language)
        .bind(&translation.model)
        .bind(&translation.created_at)
        .bind(&translation.glossary_used)
        .bind(translation.input_tokens)
        .bind(translation.output_tokens)
        .bind(&translation.model_profile_id)
        .bind(&translation.provider_kind)
        .bind(&translation.provider_config_id)
        .bind(&translation.endpoint_mode)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn cleanup_expired_translations(&self, cache_days: i32) -> Result<u64, sqlx::Error> {
        let result = sqlx::query(
            "DELETE FROM translations WHERE created_at < datetime('now', ? || ' days')",
        )
        .bind(-cache_days)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected())
    }

    // ============================================
    // Settings Operations
    // ============================================

    pub async fn get_settings(&self) -> Result<UserSettingsRow, sqlx::Error> {
        sqlx::query_as::<_, UserSettingsRow>(
            r#"
            SELECT id, max_history_count, preferred_model, auto_detect_language, double_press_interval,
                   translation_cache_days, show_source_app, popup_position, launch_at_login, paste_delay_ms,
                   anthropic_base_url, preferred_model_profile_id, needs_ai_reconnect, api_key, updated_at
            FROM user_settings
            WHERE id = 'default'
            "#,
        )
        .fetch_one(&self.pool)
        .await
    }

    pub async fn update_settings(&self, settings: &UserSettingsRow) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            UPDATE user_settings SET
                max_history_count = ?,
                auto_detect_language = ?,
                double_press_interval = ?,
                translation_cache_days = ?,
                show_source_app = ?,
                popup_position = ?,
                launch_at_login = ?,
                paste_delay_ms = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = 'default'
            "#,
        )
        .bind(settings.max_history_count)
        .bind(settings.auto_detect_language)
        .bind(settings.double_press_interval)
        .bind(settings.translation_cache_days)
        .bind(settings.show_source_app)
        .bind(&settings.popup_position)
        .bind(settings.launch_at_login)
        .bind(settings.paste_delay_ms)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn get_ai_provider_configs(&self) -> Result<Vec<AiProviderConfigRow>, sqlx::Error> {
        sqlx::query_as::<_, AiProviderConfigRow>(
            r#"
            SELECT id, display_name, provider_kind, endpoint_mode, base_url, auth_scheme,
                   enabled, created_at, updated_at
            FROM ai_provider_configs
            WHERE id IN ('openai', 'anthropic', 'google')
            ORDER BY CASE provider_kind
                WHEN 'anthropic' THEN 1
                WHEN 'openai' THEN 2
                WHEN 'google' THEN 3
                ELSE 4
            END
            "#,
        )
        .fetch_all(&self.pool)
        .await
    }

    pub async fn get_ai_provider_config(
        &self,
        id: &str,
    ) -> Result<Option<AiProviderConfigRow>, sqlx::Error> {
        sqlx::query_as::<_, AiProviderConfigRow>(
            r#"
            SELECT id, display_name, provider_kind, endpoint_mode, base_url, auth_scheme,
                   enabled, created_at, updated_at
            FROM ai_provider_configs
            WHERE id = ?
            "#,
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn set_ai_connection(&self, profile_id: &str, chatgpt: bool) -> Result<(), String> {
        let kind = model_provider(profile_id).ok_or("지원하지 않는 모델입니다.")?;
        let scheme = match (chatgpt, kind) {
            (true, ProviderKind::OpenAi) => AuthScheme::ChatGptOAuth,
            (true, _) => {
                return Err("ChatGPT 로그인은 OpenAI 모델에서만 사용할 수 있습니다.".into())
            }
            (false, _) => kind.default_auth_scheme(),
        };
        let mut tx = self.pool.begin().await.map_err(|e| e.to_string())?;
        sqlx::query("UPDATE ai_provider_configs SET auth_scheme = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
            .bind(scheme.as_db_value()).bind(kind.as_db_value())
            .execute(&mut *tx).await.map_err(|e| e.to_string())?;
        sqlx::query("UPDATE user_settings SET preferred_model_profile_id = ?, needs_ai_reconnect = 0, updated_at = CURRENT_TIMESTAMP WHERE id = 'default'")
            .bind(profile_id).execute(&mut *tx).await.map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())
    }

    pub async fn get_ai_model_profiles(&self) -> Result<Vec<AiModelProfileRow>, sqlx::Error> {
        let profiles = sqlx::query_as::<_, AiModelProfileRow>(
            r#"
            SELECT id, provider_config_id, display_name, model_id, api_interface,
                   supports_streaming, max_output_tokens, sort_order, created_at, updated_at
            FROM ai_model_profiles
            ORDER BY sort_order ASC, display_name ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(profiles
            .into_iter()
            .filter(|profile| model_provider(&profile.id).is_some())
            .collect())
    }

    pub async fn get_ai_model_profile(
        &self,
        id: &str,
    ) -> Result<Option<AiModelProfileRow>, sqlx::Error> {
        if model_provider(id).is_none() {
            return Ok(None);
        }
        sqlx::query_as::<_, AiModelProfileRow>(
            r#"
            SELECT id, provider_config_id, display_name, model_id, api_interface,
                   supports_streaming, max_output_tokens, sort_order, created_at, updated_at
            FROM ai_model_profiles
            WHERE id = ?
            "#,
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn delete_api_key(&self) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE user_settings SET api_key = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = 'default'"
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub fn validate_api_key_format(api_key: &str) -> bool {
        // Different providers use different key formats, so only reject obviously unusable input.
        let trimmed = api_key.trim();
        trimmed.len() > 10 && !trimmed.chars().any(char::is_whitespace)
    }

    // ============================================
    // Monitor Window Size Operations
    // ============================================

    /// Get saved window width for a specific monitor
    pub async fn get_monitor_window_width(
        &self,
        monitor_key: &str,
    ) -> Result<Option<i32>, sqlx::Error> {
        let row: Option<(i32,)> =
            sqlx::query_as("SELECT window_width FROM monitor_window_sizes WHERE monitor_key = ?")
                .bind(monitor_key)
                .fetch_optional(&self.pool)
                .await?;

        Ok(row.map(|(width,)| width))
    }

    /// Save window width for a specific monitor
    pub async fn save_monitor_window_width(
        &self,
        monitor_key: &str,
        width: i32,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO monitor_window_sizes (monitor_key, window_width, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(monitor_key) DO UPDATE SET
                window_width = excluded.window_width,
                updated_at = CURRENT_TIMESTAMP
            "#,
        )
        .bind(monitor_key)
        .bind(width)
        .execute(&self.pool)
        .await?;

        Ok(())
    }
}

// ============================================
// Row Types
// ============================================

#[derive(Debug, sqlx::FromRow)]
pub struct ClipboardItemRow {
    pub kind: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub image_size: Option<i64>,
    pub id: String,
    pub content: String,
    pub content_preview: String,
    pub copied_at: String,
    pub source_app: Option<String>,
    pub is_pinned: i32,
    pub character_count: Option<i32>,
    pub word_count: Option<i32>,
    pub updated_at: Option<String>,
}

#[derive(Debug, sqlx::FromRow)]
pub struct GlossaryEntryRow {
    pub id: String,
    pub keyword: String,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
    pub usage_count: i32,
}

#[derive(Debug, sqlx::FromRow)]
pub struct TranslationRow {
    pub id: String,
    pub source_text: String,
    pub translated_text: String,
    pub source_language: String,
    pub target_language: String,
    pub model: String,
    pub created_at: String,
    pub glossary_used: Option<String>,
    pub input_tokens: Option<i32>,
    pub output_tokens: Option<i32>,
    pub model_profile_id: Option<String>,
    pub provider_kind: Option<String>,
    pub provider_config_id: Option<String>,
    pub endpoint_mode: Option<String>,
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserSettingsRow {
    pub id: String,
    pub max_history_count: i32,
    pub preferred_model: String,
    pub auto_detect_language: i32,
    pub double_press_interval: i32,
    pub translation_cache_days: i32,
    pub show_source_app: i32,
    pub popup_position: String,
    pub launch_at_login: i32,
    pub paste_delay_ms: i32,
    pub anthropic_base_url: String,
    pub preferred_model_profile_id: Option<String>,
    pub needs_ai_reconnect: i32,
    pub api_key: Option<String>,
    pub updated_at: String,
}

impl UserSettingsRow {
    pub fn allow_ai_request(&self, text: &str) -> Result<(), String> {
        if self.needs_ai_reconnect != 0 {
            return Err("이전 AI 연결이 변경되었습니다. 설정 → AI 연결에서 사용할 서비스를 직접 선택해 주세요.".into());
        }
        if crate::protected_clips::label(text).is_some() {
            return Err("API 키가 포함된 텍스트는 AI에 전송하지 않습니다.".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct AiProviderConfigRow {
    pub id: String,
    pub display_name: String,
    pub provider_kind: String,
    pub endpoint_mode: String,
    pub base_url: String,
    pub auth_scheme: String,
    pub enabled: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct AiModelProfileRow {
    pub id: String,
    pub provider_config_id: String,
    pub display_name: String,
    pub model_id: String,
    pub api_interface: String,
    pub supports_streaming: i32,
    pub max_output_tokens: i32,
    pub sort_order: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[cfg(test)]
mod tests {
    use super::{ClipboardItemRow, Database, DEFAULT_PREFERRED_MODEL};
    use chrono::Utc;
    use sqlx::sqlite::SqlitePoolOptions;

    fn test_db_path() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("transclip-test-{}.db", uuid::Uuid::new_v4()))
    }

    #[tokio::test]
    async fn cleanup_old_clipboard_items_preserves_pinned_items() {
        let path = test_db_path();
        let db = Database::new(&path).await.expect("db should initialize");

        let pinned = ClipboardItemRow {
            kind: "text".into(),
            width: None,
            height: None,
            image_size: None,
            id: "pinned".to_string(),
            content: "pinned".to_string(),
            content_preview: "pinned".to_string(),
            copied_at: Utc::now().to_rfc3339(),
            source_app: None,
            is_pinned: 1,
            character_count: Some(6),
            word_count: Some(1),
            updated_at: None,
        };
        db.insert_clipboard_item(&pinned)
            .await
            .expect("should insert pinned item");

        for idx in 0..5 {
            let content = format!("unpinned-{idx}");
            let item = ClipboardItemRow {
                kind: "text".into(),
                width: None,
                height: None,
                image_size: None,
                id: format!("unpinned-{idx}"),
                content: content.clone(),
                content_preview: content,
                copied_at: Utc::now().to_rfc3339(),
                source_app: None,
                is_pinned: 0,
                character_count: Some(10),
                word_count: Some(1),
                updated_at: None,
            };
            db.insert_clipboard_item(&item)
                .await
                .expect("should insert unpinned item");
        }

        db.cleanup_old_clipboard_items(3)
            .await
            .expect("cleanup should succeed");

        let (items, total) = db
            .get_clipboard_history(50, 0, None, None)
            .await
            .expect("should fetch history");

        assert_eq!(total, 3);
        assert_eq!(items.len(), 3);
        assert!(items
            .iter()
            .any(|item| item.id == "pinned" && item.is_pinned == 1));

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn validate_api_key_format_rejects_short_or_whitespace_values() {
        assert!(Database::validate_api_key_format(
            "sk-ant-this-is-a-valid-looking-key"
        ));
        assert!(Database::validate_api_key_format(
            "sk-this-is-a-valid-looking-provider-key"
        ));
        assert!(Database::validate_api_key_format(
            "AIzaSyValidLookingGoogleKey"
        ));
        assert!(!Database::validate_api_key_format("short"));
        assert!(!Database::validate_api_key_format("key with whitespace"));
    }

    #[tokio::test]
    async fn initializes_default_settings_with_sonnet_model_on_new_database() {
        let path = test_db_path();
        let db = Database::new(&path).await.expect("db should initialize");

        let settings = db.get_settings().await.expect("should fetch settings");

        assert!(db.images_enabled().await.unwrap());
        assert_eq!(settings.preferred_model, DEFAULT_PREFERRED_MODEL);
        assert_eq!(settings.anthropic_base_url, "https://api.anthropic.com");

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn setup_completion_and_connection_survive_restart() {
        let path = test_db_path();
        let db = Database::new(&path).await.unwrap();
        assert!(db.needs_onboarding().await.unwrap());
        assert!(!db.record_launch("0.1.30").await.unwrap());
        assert!(!db.record_launch("0.1.30").await.unwrap());
        assert!(db.record_launch("0.1.31").await.unwrap());
        db.complete_onboarding().await.unwrap();
        db.set_ai_connection("openai:gpt-6-luna", true)
            .await
            .unwrap();
        assert!(db
            .set_ai_connection("google:gemini-3.8-flash", true)
            .await
            .is_err());
        assert!(db.set_ai_connection("openai:unknown", false).await.is_err());

        sqlx::query("UPDATE ai_provider_configs SET endpoint_mode = 'custom', base_url = 'https://example.org' WHERE id = 'openai'")
            .execute(&db.pool).await.unwrap();
        let stale = db.get_ai_provider_config("openai").await.unwrap().unwrap();
        assert_eq!(
            crate::ai::ProviderConfig::try_from(stale).unwrap().base_url,
            crate::ai::DEFAULT_OPENAI_BASE_URL
        );
        drop(db);

        let db = Database::new(&path).await.unwrap();
        assert!(!db.needs_onboarding().await.unwrap());
        assert_eq!(
            db.get_settings()
                .await
                .unwrap()
                .preferred_model_profile_id
                .as_deref(),
            Some("openai:gpt-6-luna")
        );
        let provider = db.get_ai_provider_config("openai").await.unwrap().unwrap();
        assert_eq!(provider.auth_scheme, "chatgpt_oauth");
        assert_eq!(provider.endpoint_mode, "public");
        assert_eq!(provider.base_url, crate::ai::DEFAULT_OPENAI_BASE_URL);
        db.set_ai_connection("openai:gpt-6-luna", false)
            .await
            .unwrap();
        assert_eq!(
            db.get_ai_provider_config("openai")
                .await
                .unwrap()
                .unwrap()
                .auth_scheme,
            "bearer"
        );
        db.set_ai_connection("google:gemini-3.8-flash", false)
            .await
            .unwrap();
        assert_eq!(
            db.get_settings()
                .await
                .unwrap()
                .preferred_model_profile_id
                .as_deref(),
            Some("google:gemini-3.8-flash")
        );
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn seeds_ai_provider_configs_and_model_profiles() {
        let path = test_db_path();
        let db = Database::new(&path).await.expect("db should initialize");

        let settings = db.get_settings().await.expect("should fetch settings");
        let providers = db
            .get_ai_provider_configs()
            .await
            .expect("should fetch providers");
        let models = db
            .get_ai_model_profiles()
            .await
            .expect("should fetch model profiles");

        assert_eq!(
            settings.preferred_model_profile_id.as_deref(),
            Some("anthropic:claude-haiku-5-5")
        );
        assert!(providers.iter().any(|provider| {
            provider.id == "anthropic"
                && provider.provider_kind == "anthropic"
                && provider.endpoint_mode == "public"
                && provider.base_url == "https://api.anthropic.com/v1"
        }));
        assert!(providers.iter().any(|provider| {
            provider.id == "openai" && provider.base_url == "https://api.openai.com/v1"
        }));
        assert!(providers.iter().any(|provider| {
            provider.id == "google"
                && provider.base_url == "https://generativelanguage.googleapis.com/v1beta"
        }));
        assert!(models.iter().any(|model| {
            model.id == "anthropic:claude-opus-5-5"
                && model.display_name == "Claude Opus 5.5"
                && model.model_id == "claude-opus-5-5"
        }));
        assert!(models.iter().any(|model| {
            model.id == "anthropic:claude-sonnet-5-5"
                && model.display_name == "Claude Sonnet 5.5"
                && model.model_id == "claude-sonnet-5-5"
        }));
        assert!(models.iter().any(|model| {
            model.id == "openai:gpt-6.1-sol"
                && model.provider_config_id == "openai"
                && model.api_interface == "openai_responses"
        }));
        assert!(models.iter().any(|model| {
            model.id == "google:gemini-3.8-flash"
                && model.provider_config_id == "google"
                && model.api_interface == "gemini_generate_content"
        }));

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn initializes_missing_default_settings_with_sonnet_model_on_existing_schema() {
        let path = test_db_path();
        let db_url = format!("sqlite:{}?mode=rwc", path.display());
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("pool should connect");

        sqlx::query(
            r#"
            CREATE TABLE user_settings (
                id TEXT PRIMARY KEY DEFAULT 'default',
                max_history_count INTEGER NOT NULL DEFAULT 50,
                preferred_model TEXT NOT NULL DEFAULT 'claude-haiku-4-5-20251001',
                auto_detect_language INTEGER NOT NULL DEFAULT 1,
                double_press_interval INTEGER NOT NULL DEFAULT 500,
                translation_cache_days INTEGER NOT NULL DEFAULT 7,
                show_source_app INTEGER NOT NULL DEFAULT 1,
                popup_position TEXT NOT NULL DEFAULT 'cursor',
                launch_at_login INTEGER NOT NULL DEFAULT 0,
                paste_delay_ms INTEGER NOT NULL DEFAULT 150,
                capture_images INTEGER NOT NULL DEFAULT 0,
                api_key TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&pool)
        .await
        .expect("should create legacy user_settings table");

        drop(pool);

        let db = Database::new(&path).await.expect("db should initialize");
        let settings = db.get_settings().await.expect("should fetch settings");

        assert!(db.images_enabled().await.unwrap());
        assert_eq!(settings.preferred_model, DEFAULT_PREFERRED_MODEL);
        assert_eq!(settings.anthropic_base_url, "https://api.anthropic.com");

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn ignores_legacy_anthropic_endpoint_and_key() {
        let path = test_db_path();
        let db_url = format!("sqlite:{}?mode=rwc", path.display());
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("pool should connect");

        sqlx::query(
            r#"
            CREATE TABLE user_settings (
                id TEXT PRIMARY KEY DEFAULT 'default',
                max_history_count INTEGER NOT NULL DEFAULT 50,
                preferred_model TEXT NOT NULL DEFAULT 'claude-haiku-4-5-20251001',
                auto_detect_language INTEGER NOT NULL DEFAULT 1,
                double_press_interval INTEGER NOT NULL DEFAULT 500,
                translation_cache_days INTEGER NOT NULL DEFAULT 7,
                show_source_app INTEGER NOT NULL DEFAULT 1,
                popup_position TEXT NOT NULL DEFAULT 'cursor',
                launch_at_login INTEGER NOT NULL DEFAULT 0,
                paste_delay_ms INTEGER NOT NULL DEFAULT 150,
                anthropic_base_url TEXT NOT NULL DEFAULT 'https://api.anthropic.com',
                api_key TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&pool)
        .await
        .expect("should create legacy user_settings table");

        sqlx::query(
            r#"
            INSERT INTO user_settings (id, preferred_model, anthropic_base_url)
            VALUES ('default', 'claude-haiku-4-5-20251001', 'https://gateway.example/anthropic/v1/messages')
            "#,
        )
        .execute(&pool)
        .await
        .expect("should insert legacy settings");

        drop(pool);

        let db = Database::new(&path).await.expect("db should initialize");
        let settings = db.get_settings().await.expect("should fetch settings");
        let anthropic = db
            .get_ai_provider_config("anthropic")
            .await
            .expect("should fetch anthropic provider")
            .expect("anthropic provider should exist");

        assert!(db.images_enabled().await.unwrap());
        assert_eq!(
            settings.preferred_model_profile_id.as_deref(),
            Some("anthropic:claude-haiku-5-5")
        );
        assert_eq!(anthropic.endpoint_mode, "public");
        assert_eq!(anthropic.base_url, "https://api.anthropic.com/v1");
        assert!(!crate::keychain::legacy_claude_allowed(&settings));
        assert!(db.record_launch("0.1.31").await.unwrap());
        assert!(settings.allow_ai_request("sample").is_err());
        drop(db);
        let db = Database::new(&path).await.unwrap();
        assert!(db
            .get_settings()
            .await
            .unwrap()
            .allow_ai_request("sample")
            .is_err());
        db.set_ai_connection("openai:gpt-6-luna", true)
            .await
            .unwrap();
        assert!(db
            .get_settings()
            .await
            .unwrap()
            .allow_ai_request("sample")
            .is_ok());
        assert!(!db.needs_onboarding().await.unwrap());

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn migrates_retired_opus_model_to_latest_opus() {
        let path = test_db_path();
        let db_url = format!("sqlite:{}?mode=rwc", path.display());
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("pool should connect");

        sqlx::query(
            r#"
            CREATE TABLE user_settings (
                id TEXT PRIMARY KEY DEFAULT 'default',
                max_history_count INTEGER NOT NULL DEFAULT 50,
                preferred_model TEXT NOT NULL DEFAULT 'claude-opus-4-6',
                auto_detect_language INTEGER NOT NULL DEFAULT 1,
                double_press_interval INTEGER NOT NULL DEFAULT 500,
                translation_cache_days INTEGER NOT NULL DEFAULT 7,
                show_source_app INTEGER NOT NULL DEFAULT 1,
                popup_position TEXT NOT NULL DEFAULT 'cursor',
                launch_at_login INTEGER NOT NULL DEFAULT 0,
                paste_delay_ms INTEGER NOT NULL DEFAULT 150,
                api_key TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&pool)
        .await
        .expect("should create legacy user_settings table");

        sqlx::query(
            "INSERT INTO user_settings (id, preferred_model) VALUES ('default', 'claude-opus-4-6')",
        )
        .execute(&pool)
        .await
        .expect("should insert legacy settings");

        drop(pool);

        let db = Database::new(&path).await.expect("db should initialize");
        let settings = db.get_settings().await.expect("should fetch settings");

        assert_eq!(settings.preferred_model, "claude-opus-5-5");
        assert_eq!(
            settings.preferred_model_profile_id.as_deref(),
            Some("anthropic:claude-opus-5-5")
        );

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn migrates_retired_sonnet_profile_to_current_default() {
        let path = test_db_path();
        let db_url = format!("sqlite:{}?mode=rwc", path.display());
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("pool should connect");

        sqlx::query(
            r#"
            CREATE TABLE user_settings (
                id TEXT PRIMARY KEY DEFAULT 'default',
                max_history_count INTEGER NOT NULL DEFAULT 50,
                preferred_model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
                preferred_model_profile_id TEXT,
                auto_detect_language INTEGER NOT NULL DEFAULT 1,
                double_press_interval INTEGER NOT NULL DEFAULT 500,
                translation_cache_days INTEGER NOT NULL DEFAULT 7,
                show_source_app INTEGER NOT NULL DEFAULT 1,
                popup_position TEXT NOT NULL DEFAULT 'cursor',
                launch_at_login INTEGER NOT NULL DEFAULT 0,
                paste_delay_ms INTEGER NOT NULL DEFAULT 150,
                api_key TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            "#,
        )
        .execute(&pool)
        .await
        .expect("should create legacy user_settings table");

        sqlx::query(
            r#"
            INSERT INTO user_settings (id, preferred_model, preferred_model_profile_id)
            VALUES ('default', 'claude-sonnet-4-6', 'anthropic:claude-sonnet-4-6')
            "#,
        )
        .execute(&pool)
        .await
        .expect("should insert legacy settings");

        drop(pool);

        let db = Database::new(&path).await.expect("db should initialize");
        let settings = db.get_settings().await.expect("should fetch settings");

        assert_eq!(settings.preferred_model, "claude-sonnet-5-5");
        assert_eq!(
            settings.preferred_model_profile_id.as_deref(),
            Some("anthropic:claude-sonnet-5-5")
        );

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn migrates_retired_profiles_for_all_providers_to_latest_models() {
        let path = test_db_path();
        let db = Database::new(&path).await.expect("db should initialize");

        for (id, provider, model_id) in [
            ("anthropic:claude-opus-4-8", "anthropic", "claude-opus-4-8"),
            ("anthropic:claude-sonnet-5", "anthropic", "claude-sonnet-5"),
            ("openai:gpt-5.5", "openai", "gpt-5.5"),
            ("openai:gpt-5.4-mini", "openai", "gpt-5.4-mini"),
            ("google:gemini-2.5-pro", "google", "gemini-2.5-pro"),
            ("google:gemini-2.5-flash", "google", "gemini-2.5-flash"),
        ] {
            sqlx::query(
                "INSERT INTO ai_model_profiles (id, provider_config_id, display_name, model_id, api_interface) VALUES (?, ?, 'legacy', ?, 'legacy')",
            )
            .bind(id)
            .bind(provider)
            .bind(model_id)
            .execute(&db.pool)
            .await
            .expect("should insert retired profile");
        }
        sqlx::query(
            "UPDATE user_settings SET preferred_model_profile_id = 'openai:gpt-5.4-mini' WHERE id = 'default'",
        )
        .execute(&db.pool)
        .await
        .expect("should select retired profile");
        drop(db);

        let db = Database::new(&path).await.expect("db should re-initialize");
        let settings = db.get_settings().await.expect("should fetch settings");
        let model_ids: Vec<String> = db
            .get_ai_model_profiles()
            .await
            .expect("should fetch profiles")
            .into_iter()
            .map(|model| model.model_id)
            .collect();

        assert_eq!(
            settings.preferred_model_profile_id.as_deref(),
            Some("openai:gpt-6-luna")
        );
        for retired in [
            "claude-opus-4-8",
            "claude-sonnet-5",
            "claude-haiku-4-5-20251001",
            "gpt-5.5",
            "gpt-5.4-mini",
            "gemini-2.5-pro",
            "gemini-2.5-flash",
        ] {
            assert!(
                !model_ids.iter().any(|id| id == retired),
                "{retired} should be removed"
            );
        }
        for latest in [
            "claude-opus-5-5",
            "claude-sonnet-5-5",
            "claude-haiku-5-5",
            "gpt-6.1-sol",
            "gpt-6-luna",
            "gemini-3.1-pro-preview",
            "gemini-3.8-flash",
        ] {
            assert!(
                model_ids.iter().any(|id| id == latest),
                "{latest} should exist"
            );
        }

        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn raises_legacy_max_output_tokens_only_once() {
        let path = test_db_path();
        let db = Database::new(&path).await.expect("db should initialize");

        let max_tokens = |db: &Database| {
            let pool = db.pool.clone();
            async move {
                sqlx::query_scalar::<_, i32>(
                    "SELECT max_output_tokens FROM ai_model_profiles WHERE id = 'anthropic:claude-sonnet-5-5'",
                )
                .fetch_one(&pool)
                .await
                .expect("profile should exist")
            }
        };

        // New databases seed the larger default and record the migration version.
        assert_eq!(max_tokens(&db).await, 16384);

        // A pre-migration database still holds the old default.
        sqlx::query("UPDATE ai_model_profiles SET max_output_tokens = 4096")
            .execute(&db.pool)
            .await
            .expect("should reset tokens");
        sqlx::query("PRAGMA user_version = 0")
            .execute(&db.pool)
            .await
            .expect("should reset version");
        drop(db);

        let db = Database::new(&path).await.expect("db should re-initialize");
        assert_eq!(max_tokens(&db).await, 16384);

        // A value the user picks afterwards must survive later launches.
        sqlx::query("UPDATE ai_model_profiles SET max_output_tokens = 4096")
            .execute(&db.pool)
            .await
            .expect("should set user value");
        drop(db);

        let db = Database::new(&path)
            .await
            .expect("db should re-initialize again");
        assert_eq!(max_tokens(&db).await, 4096);

        let _ = std::fs::remove_file(path);
    }
}
