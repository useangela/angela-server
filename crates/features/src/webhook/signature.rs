//! Stripe's webhook signature scheme, as `stripe.webhooks.constructEvent`
//! checks it: `Stripe-Signature: t=<unix>,v1=<hex>[,v1=…]`, each `v1` an
//! HMAC-SHA256 of `"<t>.<raw body>"` under the endpoint secret, and `t` within
//! the tolerance of now.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

/// Stripe's default tolerance.
pub const TOLERANCE_SECS: i64 = 300;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SignatureError {
    #[error("Unable to extract timestamp and signatures from header")]
    Malformed,
    #[error("No signatures found matching the expected signature for payload")]
    NoMatch,
    #[error("Timestamp outside the tolerance zone")]
    Expired,
}

/// Verify `payload` against `header` under `secret` at `now` (unix seconds).
pub fn verify(payload: &[u8], header: &str, secret: &str, now: i64) -> Result<(), SignatureError> {
    let mut timestamp = None;
    let mut signatures = Vec::new();
    for part in header.split(',') {
        match part.trim().split_once('=') {
            Some(("t", t)) => timestamp = t.parse::<i64>().ok(),
            Some(("v1", sig)) => signatures.push(sig),
            _ => {}
        }
    }
    let Some(timestamp) = timestamp else {
        return Err(SignatureError::Malformed);
    };
    if signatures.is_empty() {
        return Err(SignatureError::NoMatch);
    }
    let matched = signatures.iter().any(|sig| {
        let Ok(expected) = hex::decode(sig) else {
            return false;
        };
        let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
            return false;
        };
        mac.update(timestamp.to_string().as_bytes());
        mac.update(b".");
        mac.update(payload);
        // Constant-time comparison.
        mac.verify_slice(&expected).is_ok()
    });
    if !matched {
        return Err(SignatureError::NoMatch);
    }
    if (now - timestamp).abs() > TOLERANCE_SECS {
        return Err(SignatureError::Expired);
    }
    Ok(())
}

/// A header for `payload`, as Stripe's test helper generates one.
pub fn sign(payload: &[u8], secret: &str, timestamp: i64) -> String {
    let mut mac = match Hmac::<Sha256>::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => return format!("t={timestamp}"),
    };
    mac.update(format!("{timestamp}.").as_bytes());
    mac.update(payload);
    format!(
        "t={timestamp},v1={}",
        hex::encode(mac.finalize().into_bytes())
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "whsec_test";
    const NOW: i64 = 1_700_000_000;

    #[test]
    fn a_fresh_signature_over_the_raw_body_verifies() {
        let body = br#"{"id":"evt_1"}"#;
        assert_eq!(
            verify(body, &sign(body, SECRET, NOW), SECRET, NOW + 10),
            Ok(())
        );
    }

    #[test]
    fn any_of_several_v1_signatures_may_match() {
        let body = b"{}";
        let header = format!("{},v1=deadbeef", sign(body, SECRET, NOW));
        assert_eq!(verify(body, &header, SECRET, NOW), Ok(()));
    }

    #[test]
    fn a_tampered_body_another_secret_or_garbage_is_refused() {
        let body = b"{}";
        let header = sign(body, SECRET, NOW);
        assert_eq!(
            verify(b"{ }", &header, SECRET, NOW),
            Err(SignatureError::NoMatch)
        );
        assert_eq!(
            verify(body, &header, "whsec_other", NOW),
            Err(SignatureError::NoMatch)
        );
        assert_eq!(
            verify(body, "nonsense", SECRET, NOW),
            Err(SignatureError::Malformed)
        );
        assert_eq!(
            verify(body, &format!("t={NOW}"), SECRET, NOW),
            Err(SignatureError::NoMatch)
        );
    }

    #[test]
    fn a_replayed_signature_outside_the_tolerance_is_refused() {
        let body = b"{}";
        let header = sign(body, SECRET, NOW);
        assert_eq!(
            verify(body, &header, SECRET, NOW + TOLERANCE_SECS + 1),
            Err(SignatureError::Expired)
        );
    }
}
