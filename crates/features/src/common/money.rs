//! Currency-aware minor-unit conversion. Comparison logic always works in integer
//! minor units; exponents here are for parsing CSV decimals and for display.

use rust_decimal::Decimal;
use rust_decimal::prelude::ToPrimitive;

use super::AngelaError;

const ZERO_DECIMAL: [&str; 16] = [
    "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv",
    "xaf", "xof", "xpf",
];
const THREE_DECIMAL: [&str; 5] = ["bhd", "jod", "kwd", "omr", "tnd"];

pub fn currency_exponent(currency: &str) -> u32 {
    let c = currency.trim().to_lowercase();
    if ZERO_DECIMAL.contains(&c.as_str()) {
        0
    } else if THREE_DECIMAL.contains(&c.as_str()) {
        3
    } else {
        2
    }
}

/// Parse a CSV decimal amount ("19.99", "1,250.00", "2000") into integer minor
/// units for `currency`, rounding half away from zero. Exact decimal arithmetic,
/// so "0.29" is 29 cents, never 28.
pub fn amount_to_minor(amount: &str, currency: &str) -> Result<i64, AngelaError> {
    let cleaned: String = amount
        .chars()
        .filter(|c| *c != ',' && !c.is_whitespace())
        .collect();
    let invalid = || {
        AngelaError::validation("invalid_amount", format!("Invalid amount: {amount:?}"))
            .with("field", "amount")
            .with("received", amount)
            .with("currency", currency)
    };
    let value: Decimal = cleaned.parse().map_err(|_| invalid())?;
    let scaled = value * Decimal::from(10_i64.pow(currency_exponent(currency)));
    scaled
        .round_dp_with_strategy(0, rust_decimal::RoundingStrategy::MidpointAwayFromZero)
        .to_i64()
        .ok_or_else(invalid)
}

pub fn minor_to_display(minor: i64, currency: &str) -> String {
    let exp = currency_exponent(currency);
    let mut d = Decimal::from(minor);
    d.set_scale(exp).unwrap_or(());
    format!("{d:.prec$}", prec = exp as usize)
}

/// `"20.00 USD"`.
pub fn display_amount(minor: i64, currency: &str) -> String {
    format!(
        "{} {}",
        minor_to_display(minor, currency),
        currency.to_uppercase()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_decimals_per_currency() {
        assert_eq!(amount_to_minor("19.99", "usd").unwrap(), 1999);
        assert_eq!(amount_to_minor("1,250.00", "eur").unwrap(), 125_000);
        assert_eq!(amount_to_minor("2000", "jpy").unwrap(), 2000);
        assert_eq!(amount_to_minor("1.234", "kwd").unwrap(), 1234);
        assert_eq!(amount_to_minor("0.29", "usd").unwrap(), 29);
        assert_eq!(amount_to_minor("-5.005", "usd").unwrap(), -501);
    }

    #[test]
    fn a_non_number_is_a_validation_error() {
        let e = amount_to_minor("abc", "usd").unwrap_err();
        assert_eq!(e.code(), "invalid_amount");
        assert!(!e.retryable());
    }

    #[test]
    fn displays_with_the_currency_exponent() {
        assert_eq!(minor_to_display(2000, "usd"), "20.00");
        assert_eq!(minor_to_display(2000, "jpy"), "2000");
        assert_eq!(minor_to_display(-5, "kwd"), "-0.005");
        assert_eq!(display_amount(1999, "usd"), "19.99 USD");
    }

    #[test]
    fn exponents_follow_iso_4217_whatever_the_case_or_padding() {
        for (currency, exp) in [
            ("usd", 2),
            ("EUR", 2),
            (" jpy ", 0),
            ("KRW", 0),
            ("xof", 0),
            ("kwd", 3),
            ("BHD", 3),
            ("tnd", 3),
            ("zzz", 2),
            ("", 2),
        ] {
            assert_eq!(currency_exponent(currency), exp, "{currency:?}");
        }
    }

    #[test]
    fn amounts_round_half_away_from_zero_on_both_sides() {
        for (amount, currency, minor) in [
            ("0.005", "usd", 1),
            ("-0.005", "usd", -1),
            ("0.0049", "usd", 0),
            ("2.5", "jpy", 3),
            ("-2.5", "jpy", -3),
            ("0.0005", "kwd", 1),
            ("1,234,567.891", "usd", 123_456_789),
            (" 12.00 ", "usd", 1200),
            ("1 000", "usd", 100_000),
            ("0", "usd", 0),
            ("-0.00", "usd", 0),
        ] {
            assert_eq!(
                amount_to_minor(amount, currency).unwrap(),
                minor,
                "{amount} {currency}"
            );
        }
    }

    #[test]
    fn what_is_not_a_finite_amount_in_range_is_refused_with_context() {
        for amount in [
            "",
            " ",
            "1.2.3",
            "$5",
            "five",
            "1e400",
            "92233720368547758.08",
        ] {
            let e = amount_to_minor(amount, "usd").unwrap_err();
            assert_eq!(
                (e.code(), e.status()),
                ("invalid_amount", 400),
                "{amount:?}"
            );
            assert_eq!(e.context()["received"], amount);
            assert_eq!(e.context()["currency"], "usd");
            assert_eq!(e.context()["field"], "amount");
        }
    }

    #[test]
    fn display_and_parse_round_trip_in_every_exponent() {
        for currency in ["usd", "jpy", "kwd"] {
            for minor in [0_i64, 1, -1, 9, 10, 99, 100, 12_345, -12_345, 1_000_000_007] {
                let shown = minor_to_display(minor, currency);
                assert_eq!(
                    amount_to_minor(&shown, currency).unwrap(),
                    minor,
                    "{minor} {currency} shown as {shown}"
                );
            }
        }
    }

    #[test]
    fn display_pads_small_and_negative_amounts() {
        assert_eq!(minor_to_display(5, "usd"), "0.05");
        assert_eq!(minor_to_display(-5, "usd"), "-0.05");
        assert_eq!(minor_to_display(0, "usd"), "0.00");
        assert_eq!(minor_to_display(0, "jpy"), "0");
        assert_eq!(minor_to_display(1, "bhd"), "0.001");
        assert_eq!(display_amount(-123_456, "eur"), "-1234.56 EUR");
        assert_eq!(display_amount(500, "Jpy"), "500 JPY");
    }
}
