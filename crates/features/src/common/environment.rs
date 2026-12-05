//! Sentry-style environment tags: free-form strings with Sentry's guardrails, so
//! they stay usable as labels and URL segments.
//!   - trimmed; empty is treated as "not provided"
//!   - max 64 chars, no whitespace or forward slash
//!   - not the literal "none" (case-insensitive)
//!
//! Case is otherwise preserved (environments are case-sensitive).

use serde_json::Value;

const MAX_LEN: usize = 64;

/// The cleaned environment, or `None` if absent/invalid — the caller decides the
/// fallback (the API key's default, then "production").
pub fn clean_environment(raw: Option<&Value>) -> Option<String> {
    clean_environment_str(raw?.as_str()?)
}

pub fn clean_environment_str(raw: &str) -> Option<String> {
    let v = raw.trim();
    let bad = v.is_empty()
        || v.chars().count() > MAX_LEN
        || v.chars().any(|c| c.is_whitespace() || c == '/')
        || v.eq_ignore_ascii_case("none");
    (!bad).then(|| v.to_owned())
}

/// The environment fallback chain: the event's own tag, then the key's default,
/// then "production".
pub fn resolve_environment(event: Option<&Value>, key_default: Option<&str>) -> String {
    clean_environment(event)
        .or_else(|| key_default.map(str::to_owned))
        .unwrap_or_else(|| "production".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_case_and_trims() {
        assert_eq!(
            clean_environment(Some(&json!("  Staging "))).as_deref(),
            Some("Staging")
        );
    }

    #[test]
    fn refuses_what_would_break_a_label() {
        for bad in [
            json!(""),
            json!("   "),
            json!("a b"),
            json!("a/b"),
            json!("None"),
            json!(7),
            json!("x".repeat(65)),
        ] {
            assert_eq!(clean_environment(Some(&bad)), None, "{bad}");
        }
        assert_eq!(clean_environment(None), None);
    }

    #[test]
    fn falls_back_to_the_key_then_production() {
        assert_eq!(
            resolve_environment(Some(&json!("dev")), Some("staging")),
            "dev"
        );
        assert_eq!(
            resolve_environment(Some(&json!("a b")), Some("staging")),
            "staging"
        );
        assert_eq!(resolve_environment(None, None), "production");
    }

    #[test]
    fn the_length_bound_counts_characters_not_bytes() {
        assert!(clean_environment_str(&"é".repeat(64)).is_some());
        assert!(clean_environment_str(&"é".repeat(65)).is_none());
        assert!(clean_environment_str(&"x".repeat(64)).is_some());
    }

    #[test]
    fn only_the_exact_word_none_is_refused() {
        for bad in ["none", "NONE", " None "] {
            assert_eq!(clean_environment_str(bad), None, "{bad:?}");
        }
        for ok in ["none-staging", "nonexistent", "n0ne"] {
            assert_eq!(clean_environment_str(ok).as_deref(), Some(ok));
        }
    }

    #[test]
    fn labels_keep_punctuation_other_than_slash_and_whitespace() {
        for ok in ["prod-eu.1", "feature_x", "PR#42", "café"] {
            assert_eq!(clean_environment_str(ok).as_deref(), Some(ok));
        }
        for bad in ["a\tb", "a\nb", "eu/west", "a\u{a0}b"] {
            assert_eq!(clean_environment_str(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn a_non_string_tag_falls_through_to_the_key() {
        for tag in [json!(null), json!(true), json!({"env": "x"}), json!(["x"])] {
            assert_eq!(resolve_environment(Some(&tag), Some("qa")), "qa", "{tag}");
        }
        assert_eq!(
            resolve_environment(Some(&json!("none")), None),
            "production"
        );
    }
}
