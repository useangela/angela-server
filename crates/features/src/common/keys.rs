//! API keys: `ag_{sk|pk}_{env}_<base62><crc32>`. Secret keys ingest processor and
//! ledger events; publishable keys are safe in the browser and only write client
//! breadcrumbs. Only the SHA-256 hash is stored.

use sha2::{Digest, Sha256};

/// Characters of a presented key used as its indexed lookup prefix.
pub const PREFIX_LEN: usize = 18;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyKind {
    Secret,
    Publishable,
}

impl KeyKind {
    pub fn tag(self) -> &'static str {
        match self {
            Self::Secret => "ag_sk_",
            Self::Publishable => "ag_pk_",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Secret => "secret",
            Self::Publishable => "publishable",
        }
    }
}

pub fn hash_api_key(key: &str) -> String {
    hex::encode(Sha256::digest(key.as_bytes()))
}

/// The indexed lookup prefix of a presented key.
pub fn key_prefix(key: &str) -> &str {
    key.get(..PREFIX_LEN).unwrap_or(key)
}

/// Which kind of key this is, by its `sk`/`pk` tag.
pub fn key_kind(key: &str) -> KeyKind {
    if key.starts_with("ag_pk_") {
        KeyKind::Publishable
    } else {
        KeyKind::Secret
    }
}

/// The bearer token of an `Authorization` header, trimmed (`Bearer` is optional
/// and case-insensitive, as the SDKs have always sent it either way).
pub fn bearer(authorization: Option<&str>) -> &str {
    let raw = authorization.unwrap_or("").trim_start();
    let token = match raw.get(..6) {
        Some(scheme) if scheme.eq_ignore_ascii_case("bearer") => raw[6..].trim_start(),
        _ => raw,
    };
    token.trim()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_like_the_typescript_generator() {
        // sha256("ag_sk_test_abc") — what scripts/gen-key.ts stored.
        assert_eq!(
            hash_api_key("ag_sk_test_abc"),
            hex::encode(Sha256::digest(b"ag_sk_test_abc"))
        );
        assert_eq!(hash_api_key("x").len(), 64);
    }

    #[test]
    fn prefix_and_kind() {
        let key = "ag_pk_live_ABCDEFG123456";
        assert_eq!(key_prefix(key), "ag_pk_live_ABCDEFG");
        assert_eq!(key_kind(key), KeyKind::Publishable);
        assert_eq!(key_kind("ag_sk_live_x"), KeyKind::Secret);
        assert_eq!(key_prefix("short"), "short");
    }

    #[test]
    fn reads_the_bearer_token() {
        assert_eq!(bearer(Some("Bearer ag_sk_1")), "ag_sk_1");
        assert_eq!(bearer(Some("bearer   ag_sk_1 ")), "ag_sk_1");
        assert_eq!(bearer(Some("ag_sk_1")), "ag_sk_1");
        assert_eq!(bearer(None), "");
    }
}
