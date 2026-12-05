//! The internal ledger CSV → canonical rows. Bad rows are collected, not thrown,
//! so one malformed line doesn't sink the whole import.

use std::collections::HashMap;

use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime};

use crate::common::constants::norm_currency;
use crate::common::money::amount_to_minor;
use crate::entities::LedgerEntryType;

#[derive(Debug, Clone, PartialEq)]
pub struct NewLedgerRow {
    pub external_ref: String,
    pub entry_type: LedgerEntryType,
    pub amount_minor: i64,
    pub currency: String,
    pub occurred_at: DateTime<FixedOffset>,
    /// 1-based line in the file; the header is row 1.
    pub source_row_num: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowError {
    pub row: i32,
    pub reason: String,
}

#[derive(Debug, Default)]
pub struct ParseResult {
    pub rows: Vec<NewLedgerRow>,
    pub errors: Vec<RowError>,
}

const REF_KEYS: [&str; 5] = ["external_ref", "reference", "stripe_id", "txn_id", "id"];
const TS_KEYS: [&str; 4] = ["timestamp", "date", "occurred_at", "created"];

fn pick<'a>(rec: &'a HashMap<String, String>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| rec.get(*k).map(String::as_str).filter(|v| !v.is_empty()))
}

fn norm_type(raw: &str) -> Option<LedgerEntryType> {
    match raw.trim().to_lowercase().as_str() {
        "payment" | "charge" | "sale" => Some(LedgerEntryType::Payment),
        "refund" | "credit" => Some(LedgerEntryType::Refund),
        _ => None,
    }
}

/// The date forms ledgers export: RFC 3339, a bare date (UTC midnight), or a
/// date-time without an offset (read as UTC).
pub fn parse_timestamp(ts: &str) -> Option<DateTime<FixedOffset>> {
    let ts = ts.trim();
    if let Ok(t) = DateTime::parse_from_rfc3339(ts) {
        return Some(t);
    }
    if let Ok(d) = NaiveDate::parse_from_str(ts, "%Y-%m-%d") {
        return Some(d.and_hms_opt(0, 0, 0)?.and_utc().fixed_offset());
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(t) = NaiveDateTime::parse_from_str(ts, fmt) {
            return Some(t.and_utc().fixed_offset());
        }
    }
    DateTime::parse_from_str(ts, "%Y-%m-%d %H:%M:%S%.f%#z")
        .ok()
        .or_else(|| DateTime::parse_from_rfc2822(ts).ok())
}

fn row_of(rec: &HashMap<String, String>, row: i32) -> Result<NewLedgerRow, String> {
    let external_ref = pick(rec, &REF_KEYS).ok_or("missing reference")?;
    let raw_type = rec.get("type").or_else(|| rec.get("entry_type"));
    let entry_type = raw_type.and_then(|t| norm_type(t)).ok_or_else(|| {
        format!(
            "invalid type: {}",
            raw_type.map_or_else(|| "undefined".to_owned(), |t| format!("{t:?}"))
        )
    })?;
    let currency = rec
        .get("currency")
        .filter(|c| !c.is_empty())
        .ok_or("missing currency")?;
    let amount = rec
        .get("amount")
        .filter(|a| !a.is_empty())
        .ok_or("missing amount")?;
    let ts = pick(rec, &TS_KEYS).ok_or("missing timestamp")?;
    let occurred_at = parse_timestamp(ts).ok_or_else(|| format!("invalid timestamp: {ts}"))?;
    let amount_minor = amount_to_minor(amount, currency).map_err(|e| e.message().to_owned())?;
    Ok(NewLedgerRow {
        external_ref: external_ref.to_owned(),
        entry_type,
        amount_minor,
        currency: norm_currency(currency),
        occurred_at,
        source_row_num: row,
    })
}

pub fn parse_ledger_csv(text: &str) -> ParseResult {
    let mut out = ParseResult::default();
    let mut reader = csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .flexible(true)
        .from_reader(text.as_bytes());
    let headers: Vec<String> = match reader.headers() {
        Ok(h) => h.iter().map(|h| h.trim().to_lowercase()).collect(),
        Err(e) => {
            out.errors.push(RowError {
                row: 1,
                reason: format!("unreadable header: {e}"),
            });
            return out;
        }
    };
    // The header is row 1.
    for (row, record) in (2_i32..).zip(reader.records()) {
        let parsed = record
            .map_err(|e| format!("unreadable row: {e}"))
            .and_then(|record| {
                let rec: HashMap<String, String> = headers
                    .iter()
                    .cloned()
                    .zip(record.iter().map(str::to_owned))
                    .collect();
                row_of(&rec, row)
            });
        match parsed {
            Ok(r) => out.rows.push(r),
            Err(reason) => out.errors.push(RowError { row, reason }),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_amounts_to_minor_units_and_preserves_in_file_duplicates() {
        let csv = "external_ref,type,amount,currency,timestamp\n\
                   ch_1,payment,20.00,usd,2024-07-12T00:00:00Z\n\
                   ch_dup,payment,50.00,usd,2024-07-11\n\
                   ch_dup,payment,50.00,usd,2024-07-11";
        let ParseResult { rows, errors } = parse_ledger_csv(csv);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].external_ref, "ch_1");
        assert_eq!(rows[0].amount_minor, 2000);
        assert_eq!(rows[0].currency, "usd");
        assert_eq!(rows[1].source_row_num, 3);
        assert_eq!(rows[2].source_row_num, 4);
    }

    #[test]
    fn handles_zero_decimal_currencies_and_thousands_separators() {
        let csv =
            "external_ref,type,amount,currency,timestamp\nch_jpy,payment,\"1,000\",jpy,2024-07-11";
        let rows = parse_ledger_csv(csv).rows;
        assert_eq!(rows[0].amount_minor, 1000);
        assert_eq!(rows[0].currency, "jpy");
    }

    #[test]
    fn normalizes_charge_and_credit_and_lowercases_currency() {
        let csv = "reference,type,amount,currency,date\nch_2,Charge,10.00,USD,2024-07-11\nre_2,Credit,5.00,USD,2024-07-11";
        let rows = parse_ledger_csv(csv).rows;
        assert_eq!(rows[0].entry_type, LedgerEntryType::Payment);
        assert_eq!(rows[1].entry_type, LedgerEntryType::Refund);
        assert_eq!(rows[0].currency, "usd");
    }

    #[test]
    fn collects_bad_rows_instead_of_failing() {
        let csv = "external_ref,type,amount,currency,timestamp\n\
                   ch_ok,payment,10.00,usd,2024-07-11\n\
                   ch_bad,wat,10.00,usd,2024-07-11\n\
                   ,payment,10.00,usd,2024-07-11";
        let ParseResult { rows, errors } = parse_ledger_csv(csv);
        assert_eq!(rows.len(), 1);
        assert_eq!(errors.len(), 2);
        assert!(
            errors[0].reason.contains("invalid type"),
            "{}",
            errors[0].reason
        );
        assert_eq!(errors[0].row, 3);
        assert!(
            errors[1].reason.contains("missing reference"),
            "{}",
            errors[1].reason
        );
    }

    #[test]
    fn parses_the_shipped_sample_ledger() {
        let result = parse_ledger_csv(include_str!("../../../../fixtures/ledger-sample.csv"));
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(!result.rows.is_empty());
    }

    #[test]
    fn reads_the_timestamp_forms_ledgers_export() {
        let iso = |s: &str| parse_timestamp(s).map(|t| t.to_rfc3339());
        assert_eq!(
            iso("2024-07-11").as_deref(),
            Some("2024-07-11T00:00:00+00:00")
        );
        assert_eq!(
            iso("2024-07-11 10:30:00").as_deref(),
            Some("2024-07-11T10:30:00+00:00")
        );
        assert_eq!(
            iso("2024-07-11T10:30:00+02:00").as_deref(),
            Some("2024-07-11T10:30:00+02:00")
        );
        assert_eq!(iso("yesterday"), None);
    }

    fn one(csv: &str) -> Result<NewLedgerRow, String> {
        let ParseResult {
            mut rows,
            mut errors,
        } = parse_ledger_csv(csv);
        match (rows.pop(), errors.pop()) {
            (Some(r), None) => Ok(r),
            (None, Some(e)) => Err(e.reason),
            other => panic!("expected one outcome, got {other:?}"),
        }
    }

    const H: &str = "external_ref,type,amount,currency,timestamp";

    #[test]
    fn quoted_fields_keep_their_commas_quotes_and_spaces_inside() {
        let r = one(&format!(
            "{H}\n\"ch_\"\"q\"\"\",payment,\"1,234.56\",usd,\"2026-07-01T10:00:00Z\""
        ))
        .unwrap();
        assert_eq!(r.external_ref, "ch_\"q\"");
        assert_eq!(r.amount_minor, 123_456);
    }

    #[test]
    fn crlf_line_endings_and_a_trailing_newline_read_like_lf() {
        let ParseResult { rows, errors } = parse_ledger_csv(&format!(
            "{H}\r\nch_1,payment,1.00,usd,2026-07-01\r\nch_2,refund,2.00,usd,2026-07-02\r\n"
        ));
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            rows.iter()
                .map(|r| (r.external_ref.as_str(), r.source_row_num))
                .collect::<Vec<_>>(),
            [("ch_1", 2), ("ch_2", 3)]
        );
        assert_eq!(rows[1].currency, "usd", "no stray \\r on the last column");
    }

    #[test]
    fn a_byte_order_mark_does_not_hide_the_first_column() {
        // What Excel's "CSV UTF-8" export writes first.
        let r = one(&format!("\u{feff}{H}\nch_1,payment,1.00,usd,2026-07-01")).unwrap();
        assert_eq!(r.external_ref, "ch_1");
    }

    #[test]
    fn headers_are_matched_case_and_space_insensitively_and_columns_in_any_order() {
        let r =
            one(" TIMESTAMP , Currency,Amount ,TYPE,External_Ref\n2026-07-01,EUR,9.99,Sale,ch_1")
                .unwrap();
        assert_eq!(
            (
                r.external_ref.as_str(),
                r.entry_type,
                r.amount_minor,
                r.currency.as_str()
            ),
            ("ch_1", LedgerEntryType::Payment, 999, "eur")
        );
    }

    #[test]
    fn every_alias_of_the_reference_type_and_timestamp_columns_is_read() {
        for (ref_col, ts_col) in [
            ("external_ref", "timestamp"),
            ("reference", "date"),
            ("stripe_id", "occurred_at"),
            ("txn_id", "created"),
            ("id", "timestamp"),
        ] {
            let r = one(&format!(
                "{ref_col},entry_type,amount,currency,{ts_col}\nref_1,refund,1.00,usd,2026-07-01"
            ))
            .unwrap_or_else(|e| panic!("{ref_col}/{ts_col}: {e}"));
            assert_eq!(r.external_ref, "ref_1", "{ref_col}");
            assert_eq!(r.entry_type, LedgerEntryType::Refund);
        }
    }

    #[test]
    fn the_first_non_empty_reference_column_wins() {
        let r = one("external_ref,reference,type,amount,currency,date\n,ch_from_ref,payment,1,usd,2026-07-01")
            .unwrap();
        assert_eq!(r.external_ref, "ch_from_ref");
    }

    #[test]
    fn missing_columns_name_what_is_missing_on_every_row() {
        let ParseResult { rows, errors } = parse_ledger_csv(
            "external_ref,type,amount,timestamp\nch_1,payment,1.00,2026-07-01\nch_2,payment,1.00,2026-07-01",
        );
        assert!(rows.is_empty());
        assert_eq!(
            errors,
            [
                RowError {
                    row: 2,
                    reason: "missing currency".into()
                },
                RowError {
                    row: 3,
                    reason: "missing currency".into()
                },
            ]
        );
        for (csv, reason) in [
            (
                "type,amount,currency,timestamp\npayment,1,usd,2026-07-01",
                "missing reference",
            ),
            (
                "external_ref,amount,currency,timestamp\nch,1,usd,2026-07-01",
                "invalid type: undefined",
            ),
            (
                "external_ref,type,currency,timestamp\nch,payment,usd,2026-07-01",
                "missing amount",
            ),
            (
                "external_ref,type,amount,currency\nch,payment,1,usd",
                "missing timestamp",
            ),
            (
                "external_ref,type,amount,currency,timestamp\nch,payment,,usd,2026-07-01",
                "missing amount",
            ),
            (
                "external_ref,type,amount,currency,timestamp\nch,payment,1,,2026-07-01",
                "missing currency",
            ),
        ] {
            assert_eq!(one(csv), Err(reason.to_owned()), "{csv}");
        }
    }

    #[test]
    fn an_unknown_type_is_quoted_in_the_reason() {
        assert_eq!(
            one(&format!("{H}\nch_1,Transfer,1.00,usd,2026-07-01")),
            Err("invalid type: \"Transfer\"".to_owned())
        );
    }

    #[test]
    fn unreadable_amounts_are_rejected_never_guessed() {
        for amount in [
            "ten",
            "$10.00",
            "1.2.3",
            "--5",
            "12,34.5x",
            "99999999999999999999.99",
        ] {
            let reason =
                one(&format!("{H}\nch_1,payment,\"{amount}\",usd,2026-07-01")).expect_err(amount);
            assert!(reason.starts_with("Invalid amount: "), "{amount}: {reason}");
        }
    }

    #[test]
    fn amounts_round_half_away_from_zero_in_the_currencys_minor_units() {
        for (amount, currency, minor) in [
            ("1.005", "usd", 101),
            ("-1.005", "usd", -101),
            ("1.004", "usd", 100),
            ("0.5", "jpy", 1),
            ("1.0005", "kwd", 1001),
            ("-10.00", "usd", -1000),
            (" 7 ", "usd", 700),
        ] {
            let r = one(&format!(
                "{H}\nch_1,payment,\"{amount}\",{currency},2026-07-01"
            ))
            .unwrap();
            assert_eq!(r.amount_minor, minor, "{amount} {currency}");
        }
    }

    #[test]
    fn unreadable_or_ambiguous_dates_are_rejected_with_the_value() {
        for ts in [
            "07/01/2026",
            "2026-13-01",
            "2026-02-30",
            "July 1st",
            "1720000000",
        ] {
            assert_eq!(
                one(&format!("{H}\nch_1,payment,1,usd,{ts}")),
                Err(format!("invalid timestamp: {ts}")),
            );
        }
    }

    #[test]
    fn more_timestamp_forms_are_read_and_offsets_kept() {
        let iso = |s: &str| parse_timestamp(s).map(|t| t.to_rfc3339());
        assert_eq!(
            iso("2026-07-01T10:30:00.250Z").as_deref(),
            Some("2026-07-01T10:30:00.250+00:00")
        );
        assert_eq!(
            iso("2026-07-01T10:30:00").as_deref(),
            Some("2026-07-01T10:30:00+00:00"),
            "no offset ⇒ UTC"
        );
        assert_eq!(
            iso("2026-07-01 10:30").as_deref(),
            Some("2026-07-01T10:30:00+00:00")
        );
        assert_eq!(
            iso("Wed, 01 Jul 2026 10:30:00 -0500").as_deref(),
            Some("2026-07-01T10:30:00-05:00")
        );
        assert_eq!(
            iso("  2026-07-01  ").as_deref(),
            Some("2026-07-01T00:00:00+00:00")
        );
        assert_eq!(iso(""), None);
    }

    #[test]
    fn short_rows_are_errors_and_extra_columns_are_ignored() {
        let ParseResult { rows, errors } = parse_ledger_csv(&format!(
            "{H}\nch_short,payment\nch_long,payment,1.00,usd,2026-07-01,extra,columns"
        ));
        assert_eq!(
            errors,
            [RowError {
                row: 2,
                reason: "missing currency".into()
            }]
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].external_ref, "ch_long");
    }

    #[test]
    fn a_header_alone_or_nothing_at_all_is_an_empty_import() {
        for csv in [H, "", "\n"] {
            let ParseResult { rows, errors } = parse_ledger_csv(csv);
            assert!(rows.is_empty() && errors.is_empty(), "{csv:?}: {errors:?}");
        }
    }

    #[test]
    fn row_numbers_count_records_after_the_header() {
        let ParseResult { rows, errors } = parse_ledger_csv(&format!(
            "{H}\nch_1,payment,1,usd,2026-07-01\nbad,nope,1,usd,2026-07-01\nch_3,payment,1,usd,2026-07-01"
        ));
        assert_eq!(
            rows.iter().map(|r| r.source_row_num).collect::<Vec<_>>(),
            [2, 4]
        );
        assert_eq!(errors[0].row, 3);
    }

    #[test]
    fn surrounding_whitespace_in_cells_is_trimmed() {
        let r = one(&format!(
            "{H}\n  ch_1  ,  payment ,  2.50 , USD ,  2026-07-01 "
        ))
        .unwrap();
        assert_eq!(
            (r.external_ref.as_str(), r.amount_minor, r.currency.as_str()),
            ("ch_1", 250, "usd")
        );
    }
}
