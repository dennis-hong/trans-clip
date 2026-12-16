use crate::database::Database;

pub const MAX_STORAGE: i64 = 500 * 1024 * 1024;
pub const TOO_LARGE: &str = "이미지가 너무 커서 저장하지 못했습니다.";
pub const READ_FAILED: &str =
    "이미지를 읽지 못했습니다. 형식과 클립보드 접근 권한을 확인해 주세요.";
pub const FULL: &str = "기록이 가득 찼습니다. 고정을 해제하거나 이미지를 삭제해 주세요.";

pub struct ImageClip {
    pub width: u32,
    pub height: u32,
    pub hash: [u8; 32],
    pub png: Vec<u8>,
    pub thumbnail: Vec<u8>,
}

#[derive(Default)]
pub struct CaptureState {
    // Serializes the final commit with capture setting changes and deletions.
    pub generation: u64,
    pub skip_count: Option<i64>,
    pub notice: Option<&'static str>,
}

impl CaptureState {
    pub fn reset(&mut self) {
        self.generation += 1;
        self.skip_count = Some(crate::pasteboard::change_count());
        self.notice = None;
    }
}

impl Database {
    pub async fn images_enabled(&self) -> Result<bool, sqlx::Error> {
        sqlx::query_scalar("SELECT capture_images FROM user_settings WHERE id = 'default'")
            .fetch_one(&self.pool)
            .await
    }

    pub async fn image_data(&self, id: &str, thumbnail: bool) -> Result<Vec<u8>, sqlx::Error> {
        let sql = if thumbnail {
            "SELECT thumbnail FROM clipboard_images WHERE clip_id = ?"
        } else {
            "SELECT png FROM clipboard_images WHERE clip_id = ?"
        };
        sqlx::query_scalar(sql).bind(id).fetch_one(&self.pool).await
    }

    pub async fn image_for_export(&self, id: &str) -> Result<(Vec<u8>, String), sqlx::Error> {
        sqlx::query_as(
            "SELECT i.png, c.copied_at FROM clipboard_images i
             JOIN clipboard_items c ON i.clip_id = c.id
             WHERE c.id = ? AND c.kind = 'image'",
        )
        .bind(id)
        .fetch_one(&self.pool)
        .await
    }

    /// Returns false without committing any evictions if the pinned clips leave no room.
    pub async fn save_image(
        &self,
        image: ImageClip,
        source: Option<String>,
        copied_at: String,
        budget: i64,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let max_count: i64 =
            sqlx::query_scalar("SELECT max_history_count FROM user_settings WHERE id = 'default'")
                .fetch_one(&mut *tx)
                .await?;
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT clip_id FROM clipboard_images WHERE width=? AND height=? AND pixel_hash=?",
        )
        .bind(image.width)
        .bind(image.height)
        .bind(image.hash.to_vec())
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(id) = existing {
            sqlx::query("UPDATE clipboard_items SET copied_at=?, source_app=coalesce(?, source_app) WHERE id=?")
                .bind(copied_at).bind(source).bind(id).execute(&mut *tx).await?;
            tx.commit().await?;
            return Ok(true);
        }
        let pinned: i64 =
            sqlx::query_scalar("SELECT count(*) FROM clipboard_items WHERE is_pinned=1")
                .fetch_one(&mut *tx)
                .await?;
        if pinned >= max_count {
            return Ok(false);
        }

        let sizes: Vec<(String, i64, bool)> = sqlx::query_as(
            "SELECT i.clip_id, length(i.png)+length(i.thumbnail), c.is_pinned
             FROM clipboard_images i JOIN clipboard_items c ON c.id=i.clip_id
             ORDER BY c.copied_at, c.id",
        )
        .fetch_all(&mut *tx)
        .await?;
        let mut excess = sizes.iter().map(|(_, size, _)| size).sum::<i64>()
            + (image.png.len() + image.thumbnail.len()) as i64
            - budget;
        for (id, size, fixed) in sizes {
            if excess <= 0 {
                break;
            }
            if fixed {
                continue;
            }
            sqlx::query("DELETE FROM clipboard_items WHERE id=?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            excess -= size;
        }
        if excess > 0 {
            return Ok(false);
        }

        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO clipboard_items (id,kind,content,content_preview,copied_at,source_app)
                     VALUES (?, 'image', '', '', ?, ?)",
        )
        .bind(&id)
        .bind(copied_at)
        .bind(source)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO clipboard_images (clip_id,width,height,pixel_hash,png,thumbnail) VALUES(?,?,?,?,?,?)")
            .bind(&id).bind(image.width).bind(image.height).bind(image.hash.to_vec())
            .bind(image.png).bind(image.thumbnail).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM clipboard_items WHERE id IN (
            SELECT id FROM clipboard_items WHERE is_pinned=0 ORDER BY copied_at DESC, id DESC LIMIT -1 OFFSET ?)")
            .bind(max_count - pinned).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(true)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::types::ClipboardItemResponse;

    fn clip(value: u8) -> ImageClip {
        ImageClip {
            width: 1440,
            height: 900,
            hash: [value; 32],
            png: vec![value; 8],
            thumbnail: vec![value; 2],
        }
    }

    async fn insert(db: &Database, value: u8, limit: i64) -> bool {
        db.save_image(
            clip(value),
            Some("Safari".into()),
            format!("2026-12-16T00:00:{value:02}Z"),
            limit,
        )
        .await
        .unwrap()
    }

    async fn database() -> Database {
        Database::new(&std::env::temp_dir().join(format!("image-{}.db", uuid::Uuid::new_v4())))
            .await
            .unwrap()
    }

    async fn disable_capture(db: &Database) {
        sqlx::query("UPDATE user_settings SET capture_images=0 WHERE id='default'")
            .execute(&db.pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn export_reads_the_stored_png_without_changing_history_or_requiring_capture() {
        let db = database().await;
        let mut image = clip(3);
        let original = include_bytes!("../icons/128x128@2x.png");
        image.png = original.to_vec();
        let copied_at = "2026-12-16T09:27:00Z";
        db.save_image(image, None, copied_at.to_owned(), MAX_STORAGE)
            .await
            .unwrap();
        db.create_clipboard_item("memo", "text", "text", 4, 1)
            .await
            .unwrap();
        let (items, _) = db
            .get_clipboard_history(1, 0, None, Some("image"))
            .await
            .unwrap();
        let id = &items[0].id;
        disable_capture(&db).await;
        assert!(!db.images_enabled().await.unwrap());
        let (bytes, date) = db.image_for_export(id).await.unwrap();
        assert_eq!(bytes, original);
        assert_eq!(date, copied_at);
        assert_eq!(
            db.get_clipboard_item_by_id(id)
                .await
                .unwrap()
                .unwrap()
                .copied_at,
            copied_at
        );
        assert!(db.image_for_export("memo").await.is_err());
        db.delete_clipboard_item(id).await.unwrap();
        assert!(db.image_for_export(id).await.is_err());
    }

    #[tokio::test]
    async fn filtered_pages_exclude_bytes_and_images_are_not_editable() {
        let db = database().await;
        db.create_clipboard_item("memo", "Safari", "Safari", 6, 1)
            .await
            .unwrap();
        assert!(insert(&db, 1, MAX_STORAGE).await);
        assert!(insert(&db, 2, MAX_STORAGE).await);
        let (rows, total) = db
            .get_clipboard_history(1, 1, Some("Safari"), Some("image"))
            .await
            .unwrap();
        assert_eq!(total, 2);
        assert_eq!(rows.len(), 1);
        let id = rows[0].id.clone();
        assert_eq!(db.image_data(&id, true).await.unwrap(), vec![1; 2]);
        let json = serde_json::to_value(ClipboardItemResponse::from(
            rows.into_iter().next().unwrap(),
        ))
        .unwrap();
        assert_eq!(json["imageSize"], 8);
        assert_eq!(json["width"], 1440);
        assert_eq!(json["kind"], "image");
        assert!(json.get("content").is_none() && json.get("png").is_none());
        assert_eq!(
            db.get_clipboard_history(10, 0, Some("1440"), None)
                .await
                .unwrap()
                .1,
            2
        );
        assert_eq!(
            db.get_clipboard_history(10, 0, None, Some("text"))
                .await
                .unwrap()
                .1,
            1
        );
        assert!(db
            .update_clipboard_item_content(&id, "a", "a", 1, 1)
            .await
            .unwrap()
            .is_none());
        assert!(db
            .find_clipboard_item_by_content("")
            .await
            .unwrap()
            .is_none());
        db.delete_clipboard_item(&id).await.unwrap();
        assert!(db.image_data(&id, false).await.is_err());
        db.clear_all_clipboard_items().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM clipboard_images")
                .fetch_one(&db.pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn pinned_images_survive_dedup_eviction_and_failed_insert() {
        let db = database().await;
        assert!(insert(&db, 1, 20).await);
        let id = db.get_clipboard_history(1, 0, None, None).await.unwrap().0[0]
            .id
            .clone();
        db.toggle_pin_clipboard_item(&id).await.unwrap();
        assert!(insert(&db, 2, 20).await);
        assert!(db
            .save_image(clip(1), None, "2026-12-16T01:00:00Z".into(), 20)
            .await
            .unwrap());
        let (rows, total) = db.get_clipboard_history(10, 0, None, None).await.unwrap();
        assert_eq!(total, 2);
        assert_eq!(rows[0].id, id);
        assert_eq!(rows[0].is_pinned, 1);
        assert_eq!(rows[0].copied_at, "2026-12-16T01:00:00Z");
        assert!(!insert(&db, 3, 15).await);
        assert!(db.image_data(&rows[1].id, false).await.is_ok());
        assert!(insert(&db, 3, 20).await);
        assert!(db.image_data(&rows[1].id, false).await.is_err());
        assert!(db.image_data(&id, false).await.is_ok());
        sqlx::query("UPDATE user_settings SET max_history_count=1")
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(!insert(&db, 4, 100).await);
        db.cleanup_old_clipboard_items(1).await.unwrap();
        assert_eq!(
            db.get_clipboard_history(10, 0, None, None).await.unwrap().1,
            1
        );
        assert!(db.image_data(&id, true).await.is_ok());
    }

    #[tokio::test]
    async fn defaults_preserve_legacy_history_and_settings_survive_restart() {
        let path = std::env::temp_dir().join(format!("legacy-{}.db", uuid::Uuid::new_v4()));
        let pool = sqlx::SqlitePool::connect(&format!("sqlite:{}?mode=rwc", path.display()))
            .await
            .unwrap();
        sqlx::query("CREATE TABLE clipboard_items (id TEXT PRIMARY KEY,content TEXT NOT NULL,
            content_preview TEXT NOT NULL,copied_at DATETIME,source_app TEXT,is_pinned INTEGER,character_count INTEGER,word_count INTEGER)")
            .execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO clipboard_items VALUES ('a','메모','메모',CURRENT_TIMESTAMP,NULL,1,2,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
        let db = Database::new(&path).await.unwrap();
        assert!(db.images_enabled().await.unwrap());
        assert!(insert(&db, 1, MAX_STORAGE).await);
        disable_capture(&db).await;
        db.pool.close().await;
        let reopened = Database::new(&path).await.unwrap();
        assert!(!reopened.images_enabled().await.unwrap());
        let (rows, total) = reopened
            .get_clipboard_history(10, 0, None, None)
            .await
            .unwrap();
        assert_eq!(total, 2);
        assert_eq!(rows[0].content, "메모");
        assert_eq!(rows[0].kind, "text");
        assert_eq!(rows[1].kind, "image");
    }
}
