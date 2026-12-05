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

    #[test]
    fn the_tolerance_edge_is_inclusive_either_way() {
        let body = b"{}";
        let header = sign(body, SECRET, NOW);
        for now in [NOW + TOLERANCE_SECS, NOW - TOLERANCE_SECS] {
            assert_eq!(verify(body, &header, SECRET, now), Ok(()), "{now}");
        }
        assert_eq!(
            verify(body, &header, SECRET, NOW - TOLERANCE_SECS - 1),
            Err(SignatureError::Expired),
            "a timestamp from the future is as suspect as one from the past"
        );
    }

    #[test]
    fn a_forged_signature_is_refused_before_its_age_is_judged() {
        let body = b"{}";
        let forged = sign(body, "whsec_other", NOW - 10_000);
        assert_eq!(
            verify(body, &forged, SECRET, NOW),
            Err(SignatureError::NoMatch),
            "an old forgery says no-match, never just expired"
        );
    }

    #[test]
    fn the_header_is_read_leniently_but_a_timestamp_is_required() {
        let body = b"{\"id\":\"evt_1\"}";
        let good = sign(body, SECRET, NOW);
        let v1 = good.split_once(",v1=").map(|(_, s)| s).unwrap_or_default();
        for header in [
            format!(" t={NOW} , v1={v1} "),
            format!("v1={v1},t={NOW}"),
            format!("t={NOW},v0=abc,v1={v1},scheme=x"),
            format!("t={NOW},v1=not-hex,v1={v1}"),
        ] {
            assert_eq!(verify(body, &header, SECRET, NOW), Ok(()), "{header}");
        }
        for header in [
            format!("t=yesterday,v1={v1}"),
            format!("v1={v1}"),
            String::new(),
            format!("ts={NOW},v1={v1}"),
        ] {
            assert_eq!(
                verify(body, &header, SECRET, NOW),
                Err(SignatureError::Malformed),
                "{header:?}"
            );
        }
        assert_eq!(
            verify(body, &format!("t={NOW},v0={v1}"), SECRET, NOW),
            Err(SignatureError::NoMatch),
            "only v1 signatures count"
        );
    }

    #[test]
    fn the_signature_covers_the_timestamp_too() {
        let body = b"{}";
        let header = sign(body, SECRET, NOW);
        let replayed = header.replacen(&format!("t={NOW}"), &format!("t={}", NOW + 1), 1);
        assert_eq!(
            verify(body, &replayed, SECRET, NOW),
            Err(SignatureError::NoMatch)
        );
    }

    #[test]
    fn any_body_round_trips_through_sign_and_verify() {
        let bodies: [&[u8]; 5] = [
            b"",
            b"{}",
            "{\"name\":\"Zoë ✓\"}".as_bytes(),
            &[0, 255, 10, 13],
            b"a,b\r\n",
        ];
        for body in bodies {
            let header = sign(body, SECRET, NOW);
            assert_eq!(verify(body, &header, SECRET, NOW), Ok(()), "{body:?}");
            let mut flipped = body.to_vec();
            flipped.push(b' ');
            assert_eq!(
                verify(&flipped, &header, SECRET, NOW),
                Err(SignatureError::NoMatch)
            );
        }
    }

    #[test]
    fn the_messages_are_stripes_own() {
        assert_eq!(
            SignatureError::Malformed.to_string(),
            "Unable to extract timestamp and signatures from header"
        );
        assert_eq!(
            SignatureError::NoMatch.to_string(),
            "No signatures found matching the expected signature for payload"
        );
        assert_eq!(
            SignatureError::Expired.to_string(),
            "Timestamp outside the tolerance zone"
        );
    }
}
