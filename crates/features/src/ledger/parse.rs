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
}
