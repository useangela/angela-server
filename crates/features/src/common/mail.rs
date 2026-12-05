//! Email via Resend. With no API key, mail is logged instead of sent (and report
//! PDFs are written to disk), so local runs never email real people.

use std::sync::Arc;

use base64::Engine;
use nest_rs::core::injectable;
use serde_json::json;

use super::AngelaError;
use super::config::AngelaConfig;

const RESEND: &str = "https://api.resend.com/emails";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Delivery {
    Resend,
    Mock { path: Option<String> },
}

impl Delivery {
    pub fn via(&self) -> &'static str {
        match self {
            Self::Resend => "resend",
            Self::Mock { .. } => "mock",
        }
    }
}

pub struct Attachment<'a> {
    pub filename: &'a str,
    pub content: &'a [u8],
}

#[injectable]
pub struct Mailer {
    #[inject]
    config: Arc<AngelaConfig>,
    http: reqwest::Client,
}

impl Mailer {
    pub async fn send(
        &self,
        to: &str,
        subject: &str,
        html: &str,
        attachment: Option<Attachment<'_>>,
    ) -> Result<Delivery, AngelaError> {
        let Some(key) = &self.config.resend_api_key else {
            let path = match attachment {
                Some(a) => Some(self.write_locally(a).await?),
                None => None,
            };
            tracing::info!(target: crate::TARGET, subject, path = path.as_deref(), "MOCK email (no Resend API key)");
            return Ok(Delivery::Mock { path });
        };

        let mut body = json!({ "from": self.config.report_from, "to": [to], "subject": subject, "html": html });
        if let (Some(a), Some(map)) = (attachment, body.as_object_mut()) {
            let content = base64::engine::general_purpose::STANDARD.encode(a.content);
            map.insert(
                "attachments".into(),
                json!([{ "filename": a.filename, "content": content }]),
            );
        }
        let res = self
            .http
            .post(RESEND)
            .bearer_auth(key.expose_secret())
            .json(&body)
            .send()
            .await
            .map_err(|e| upstream(nest_rs::core::error_message(&e)))?;
        if !res.status().is_success() {
            // An email provider having a bad minute is transient by nature.
            return Err(upstream(format!("Resend failed {}", res.status().as_u16()))
                .with("status", i64::from(res.status().as_u16())));
        }
        Ok(Delivery::Resend)
    }

    async fn write_locally(&self, a: Attachment<'_>) -> Result<String, AngelaError> {
        let dir = &self.config.report_out_dir;
        let io = |e: std::io::Error| {
            AngelaError::internal("config_error", "could not write the report locally")
                .caused_by(nest_rs::core::error_message(&e))
        };
        tokio::fs::create_dir_all(dir).await.map_err(io)?;
        let path = dir.join(a.filename);
        tokio::fs::write(&path, a.content).await.map_err(io)?;
        Ok(path.display().to_string())
    }
}

fn upstream(message: impl Into<String>) -> AngelaError {
    AngelaError::transient("upstream_unavailable", message).with("upstream", "resend")
}
