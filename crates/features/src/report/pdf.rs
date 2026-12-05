//! The report PDF, laid out as the TS pdfkit document was: A4, 50pt margins,
//! the PDF standard fonts (Helvetica, Helvetica-Bold, Courier — never
//! embedded) in WinAnsi, pdfkit's line heights, word wrap and page breaks.

use pdf_writer::{Content, Finish, Name, Pdf, Rect, Ref, Str};

use super::data::{ReportData, label_for, money, timestamp};

const PAGE_W: f32 = 595.28;
const PAGE_H: f32 = 841.89;
const MARGIN: f32 = 50.0;
const WIDTH: f32 = PAGE_W - 2.0 * MARGIN;

const INK: &str = "#111524";
const DIM: &str = "#6b7488";
const ACCENT: &str = "#4f46e5";
const RULE: &str = "#e5e8f0";

fn severity_color(severity: &str) -> &'static str {
    match severity {
        "critical" => "#e5484d",
        "high" => "#f76808",
        "medium" => "#b7791f",
        "low" => "#4f6bed",
        _ => INK,
    }
}

/// Helvetica's advance widths, `' '..='~'`, in 1/1000 em.
const HELVETICA: [u16; 95] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, //
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, //
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, //
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, //
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, //
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/// Helvetica-Bold's advance widths, `' '..='~'`, in 1/1000 em.
const HELVETICA_BOLD: [u16; 95] = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, //
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, //
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, //
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, //
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, //
    611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Font {
    Regular,
    Bold,
    Mono,
}

impl Font {
    const fn resource(self) -> Name<'static> {
        match self {
            Self::Regular => Name(b"F1"),
            Self::Bold => Name(b"F2"),
            Self::Mono => Name(b"F3"),
        }
    }

    const fn base(self) -> Name<'static> {
        match self {
            Self::Regular => Name(b"Helvetica"),
            Self::Bold => Name(b"Helvetica-Bold"),
            Self::Mono => Name(b"Courier"),
        }
    }

    /// The AFM ascender, where pdfkit puts the baseline below a line's top.
    const fn ascender(self) -> f32 {
        match self {
            Self::Regular | Self::Bold => 718.0,
            Self::Mono => 629.0,
        }
    }

    /// pdfkit's `lineHeight(size, true)`: the AFM bounding box's height.
    fn line_height(self, size: f32) -> f32 {
        let em = match self {
            Self::Regular => 1156.0,
            Self::Bold => 1190.0,
            Self::Mono => 1055.0,
        };
        em / 1000.0 * size
    }

    fn advance(self, byte: u8) -> u16 {
        if self == Self::Mono {
            return 600;
        }
        let table = if self == Self::Bold {
            &HELVETICA_BOLD
        } else {
            &HELVETICA
        };
        match byte {
            b' '..=b'~' => table[usize::from(byte - b' ')],
            0x85 | 0x97 => 1000,
            0xB7 => 278,
            _ => 556,
        }
    }

    fn width(self, text: &[u8], size: f32, spacing: f32) -> f32 {
        text.iter()
            .map(|b| f32::from(self.advance(*b)) / 1000.0 * size + spacing)
            .sum()
    }
}

/// `text` in WinAnsiEncoding, what the standard fonts read; a character it
/// cannot hold prints as `?`, as pdfkit's standard fonts print it.
fn win_ansi(text: &str) -> Vec<u8> {
    text.chars()
        .map(|c| match c {
            ' '..='~' => c as u8,
            '\u{a0}'..='\u{ff}' => u8::try_from(u32::from(c)).unwrap_or(b'?'),
            '€' => 0x80,
            '‚' => 0x82,
            'ƒ' => 0x83,
            '„' => 0x84,
            '…' => 0x85,
            '†' => 0x86,
            '‡' => 0x87,
            'ˆ' => 0x88,
            '‰' => 0x89,
            'Š' => 0x8A,
            '‹' => 0x8B,
            'Œ' => 0x8C,
            'Ž' => 0x8E,
            '\u{2018}' => 0x91,
            '\u{2019}' => 0x92,
            '\u{201c}' => 0x93,
            '\u{201d}' => 0x94,
            '•' => 0x95,
            '–' => 0x96,
            '—' => 0x97,
            '˜' => 0x98,
            '™' => 0x99,
            'š' => 0x9A,
            '›' => 0x9B,
            'œ' => 0x9C,
            'ž' => 0x9E,
            'Ÿ' => 0x9F,
            _ => b'?',
        })
        .collect()
}

fn rgb(hex: &str) -> [f32; 3] {
    let channel = |i: usize| {
        hex.get(i..i + 2)
            .and_then(|h| u8::from_str_radix(h, 16).ok())
            .map_or(0.0, |v| f32::from(v) / 255.0)
    };
    [channel(1), channel(3), channel(5)]
}

/// One run of text on a line: its bytes, its colour.
struct Run {
    text: Vec<u8>,
    color: &'static str,
}

/// A pdfkit-like cursor over pages: `y` grows downwards from the top margin.
struct Doc {
    pages: Vec<Content>,
    page: Content,
    y: f32,
    font: Font,
    size: f32,
    color: &'static str,
}

impl Doc {
    fn new() -> Self {
        Self {
            pages: Vec::new(),
            page: Content::new(),
            y: MARGIN,
            font: Font::Regular,
            size: 12.0,
            color: INK,
        }
    }

    fn set(&mut self, font: Font, size: f32, color: &'static str) -> &mut Self {
        self.font = font;
        self.size = size;
        self.color = color;
        self
    }

    fn line_height(&self) -> f32 {
        self.font.line_height(self.size)
    }

    fn move_down(&mut self, lines: f32) {
        self.y += self.line_height() * lines;
    }

    /// A fresh page when a line of `height` would cross the bottom margin.
    fn room_for(&mut self, height: f32) {
        if self.y + height > PAGE_H - MARGIN && self.y > MARGIN {
            let done = std::mem::replace(&mut self.page, Content::new());
            self.pages.push(done);
            self.y = MARGIN;
        }
    }

    fn draw(&mut self, x: f32, text: &[u8], color: &str, spacing: f32) {
        let [r, g, b] = rgb(color);
        let baseline = PAGE_H - self.y - self.font.ascender() / 1000.0 * self.size;
        self.page.set_fill_rgb(r, g, b);
        self.page.begin_text();
        self.page.set_font(self.font.resource(), self.size);
        if spacing != 0.0 {
            self.page.set_char_spacing(spacing);
        }
        self.page.next_line(x, baseline);
        self.page.show(Str(text));
        self.page.end_text();
    }

    /// `runs` as one paragraph, wrapped at the margin less `indent`.
    fn paragraph(&mut self, runs: &[Run], indent: f32) {
        let width = WIDTH - indent;
        let lines = wrap(runs, self.font, self.size, width);
        for line in lines {
            let height = self.line_height();
            self.room_for(height);
            let mut x = MARGIN + indent;
            for (text, color) in &line {
                self.draw(x, text, color, 0.0);
                x += self.font.width(text, self.size, 0.0);
            }
            self.y += height;
        }
    }

    fn text(&mut self, text: &str) {
        let color = self.color;
        self.paragraph(
            &[Run {
                text: win_ansi(text),
                color,
            }],
            0.0,
        );
    }

    fn text_indented(&mut self, text: &str, indent: f32) {
        let color = self.color;
        self.paragraph(
            &[Run {
                text: win_ansi(text),
                color,
            }],
            indent,
        );
    }

    /// One line, letter-spaced (the header's wordmark).
    fn spaced(&mut self, text: &str, spacing: f32) {
        let height = self.line_height();
        self.room_for(height);
        let color = self.color;
        self.draw(MARGIN, &win_ansi(text), color, spacing);
        self.page.set_char_spacing(0.0);
        self.y += height;
    }

    fn centered(&mut self, text: &str) {
        let bytes = win_ansi(text);
        let height = self.line_height();
        self.room_for(height);
        let x = MARGIN + (WIDTH - self.font.width(&bytes, self.size, 0.0)).max(0.0) / 2.0;
        let color = self.color;
        self.draw(x, &bytes, color, 0.0);
        self.y += height;
    }

    /// A hairline across the text column, then a little air.
    fn rule(&mut self) {
        let [r, g, b] = rgb(RULE);
        let y = PAGE_H - self.y;
        self.page.set_stroke_rgb(r, g, b);
        self.page.set_line_width(1.0);
        self.page.move_to(MARGIN, y);
        self.page.line_to(PAGE_W - MARGIN, y);
        self.page.stroke();
        self.move_down(0.7);
    }

    fn finish(mut self) -> Vec<u8> {
        self.pages.push(self.page);
        let mut pdf = Pdf::new();
        let catalog = Ref::new(1);
        let tree = Ref::new(2);
        let fonts = [Font::Regular, Font::Bold, Font::Mono];
        let font_ref =
            |f: Font| Ref::new(3 + fonts.iter().position(|x| *x == f).map_or(0, |i| i as i32));
        let first_page = 3 + fonts.len() as i32;
        let page_refs: Vec<(Ref, Ref)> = (0..self.pages.len() as i32)
            .map(|i| {
                (
                    Ref::new(first_page + 2 * i),
                    Ref::new(first_page + 2 * i + 1),
                )
            })
            .collect();

        pdf.catalog(catalog).pages(tree);
        pdf.pages(tree)
            .kids(page_refs.iter().map(|(page, _)| *page))
            .count(page_refs.len() as i32);
        for f in fonts {
            pdf.type1_font(font_ref(f))
                .base_font(f.base())
                .encoding_predefined(Name(b"WinAnsiEncoding"));
        }
        for ((page, contents), content) in page_refs.iter().zip(self.pages) {
            let mut p = pdf.page(*page);
            p.media_box(Rect::new(0.0, 0.0, PAGE_W, PAGE_H))
                .parent(tree)
                .contents(*contents);
            let mut resources = p.resources();
            let mut dict = resources.fonts();
            for f in fonts {
                dict.pair(f.resource(), font_ref(f));
            }
            dict.finish();
            resources.finish();
            p.finish();
            pdf.stream(*contents, &content.finish());
        }
        pdf.finish()
    }
}

/// Greedy word wrap of coloured runs at `width`: each line a list of
/// `(bytes, colour)` pieces. A word wider than a line breaks by characters.
fn wrap(runs: &[Run], font: Font, size: f32, width: f32) -> Vec<Vec<(Vec<u8>, &'static str)>> {
    let mut lines: Vec<Vec<(Vec<u8>, &'static str)>> = Vec::new();
    let mut line: Vec<(Vec<u8>, &'static str)> = Vec::new();
    let mut used = 0.0_f32;
    let push =
        |line: &mut Vec<(Vec<u8>, &'static str)>, bytes: &[u8], color: &'static str| match line
            .last_mut()
        {
            Some((last, c)) if *c == color => last.extend_from_slice(bytes),
            _ => line.push((bytes.to_vec(), color)),
        };
    for run in runs {
        // Words keep their trailing space, so a run's spacing survives.
        for word in run.text.split_inclusive(|b| *b == b' ') {
            let trimmed = word.strip_suffix(b" ").unwrap_or(word);
            let w = font.width(word, size, 0.0);
            let w_trimmed = font.width(trimmed, size, 0.0);
            if used + w_trimmed > width && used > 0.0 {
                lines.push(std::mem::take(&mut line));
                used = 0.0;
            }
            if w_trimmed > width {
                for b in word {
                    let bw = font.width(&[*b], size, 0.0);
                    if used + bw > width && used > 0.0 {
                        lines.push(std::mem::take(&mut line));
                        used = 0.0;
                    }
                    push(&mut line, &[*b], run.color);
                    used += bw;
                }
                continue;
            }
            push(&mut line, word, run.color);
            used += w;
        }
    }
    if !line.is_empty() || lines.is_empty() {
        lines.push(line);
    }
    lines
}

/// `toUTCString()`: `Sat, 05 Dec 2026 08:00:00 GMT`.
fn utc_string(data: &ReportData) -> String {
    data.generated_at
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

/// A JS `padEnd`.
fn pad(s: &str, n: usize) -> String {
    format!("{s:<n$}")
}

/// The report as PDF bytes.
pub fn render(data: &ReportData) -> Vec<u8> {
    let mut doc = Doc::new();

    // Header
    doc.set(Font::Bold, 9.0, ACCENT).spaced("ANGELA", 2.0);
    doc.move_down(0.3);
    doc.set(Font::Bold, 20.0, INK)
        .text("Daily reconciliation report");
    doc.set(Font::Regular, 10.0, DIM);
    let account = data
        .stripe_account
        .as_deref()
        .map(|a| format!("  ·  {a}"))
        .unwrap_or_default();
    doc.text(&format!("{}{account}", data.workspace_name));
    doc.text(&utc_string(data));
    doc.move_down(1.0);
    doc.rule();

    // Summary
    doc.set(Font::Bold, 12.0, INK).text("Summary");
    doc.move_down(0.4);
    doc.set(Font::Regular, 10.0, DIM);
    doc.text(&format!(
        "Open incidents: {}   (critical {} · high {} · medium {} · low {})",
        data.counts.open,
        data.severity_count("critical"),
        data.severity_count("high"),
        data.severity_count("medium"),
        data.severity_count("low"),
    ));
    doc.text(&format!(
        "Records checked: {} reconciled of {} events",
        data.counts.reconciled, data.counts.events_total
    ));
    if let Some(run) = &data.run {
        doc.text(&format!(
            "Last run: scanned {} events / {} ledger rows · {}",
            run.financial_events_scanned,
            run.ledger_entries_scanned,
            timestamp(run.finished_at.as_ref().unwrap_or(&run.started_at)),
        ));
    }
    doc.move_down(1.0);

    // Discrepancies
    doc.set(Font::Bold, 12.0, INK).text("Discrepancies");
    doc.move_down(0.4);
    if data.incidents.is_empty() {
        doc.set(Font::Regular, 10.0, DIM)
            .text("None — Stripe and the ledger are in sync.");
    } else {
        for inc in &data.incidents {
            doc.set(Font::Bold, 10.0, INK);
            let subject = inc
                .subject
                .as_deref()
                .map(|s| format!("   {s}"))
                .unwrap_or_default();
            doc.paragraph(
                &[
                    Run {
                        text: win_ansi(&format!("{}   ", inc.severity.to_uppercase())),
                        color: severity_color(&inc.severity),
                    },
                    Run {
                        text: win_ansi(&format!("{}{subject}", label_for(&inc.kind))),
                        color: INK,
                    },
                ],
                0.0,
            );
            doc.set(Font::Regular, 9.0, DIM)
                .text_indented(&inc.message, 14.0);
            doc.move_down(0.35);
        }
    }
    doc.move_down(0.6);

    // Records checked (monospace for alignment)
    doc.set(Font::Bold, 12.0, INK).text("Records checked");
    doc.move_down(0.4);
    if data.reconciled.is_empty() {
        doc.set(Font::Regular, 10.0, DIM)
            .text("No reconciled records yet.");
    } else {
        doc.set(Font::Mono, 9.0, DIM);
        for r in &data.reconciled {
            let date: String = timestamp(&r.occurred_at).chars().take(10).collect();
            doc.text(&format!(
                "{}{}{}{date}",
                pad(&r.event_type, 8),
                pad(&r.external_id, 18),
                pad(&money(r.amount_minor, &r.currency), 16),
            ));
        }
    }

    doc.move_down(1.2);
    doc.set(Font::Regular, 8.0, DIM)
        .centered("Generated by angela - deterministic Stripe / ledger reconciliation.");

    doc.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::report::data::tests::sample;

    fn page_count(pdf: &[u8]) -> usize {
        String::from_utf8_lossy(pdf).matches("/MediaBox").count()
    }

    #[test]
    fn renders_a_pdf_naming_the_standard_fonts() {
        let pdf = render(&sample());
        assert!(pdf.starts_with(b"%PDF"));
        let text = String::from_utf8_lossy(&pdf);
        for font in [
            "/Helvetica",
            "/Helvetica-Bold",
            "/Courier",
            "/WinAnsiEncoding",
        ] {
            assert!(text.contains(font), "{font}");
        }
        assert!(text.contains("Daily reconciliation report"));
        assert!(text.contains("Amount mismatch   ch_1"));
        // Monospace columns, padded as the TS padEnd padded them.
        assert!(text.contains("payment ch_1              20.00 USD       2026-12-04"));
        assert!(text.trim_end().ends_with("%%EOF"));
    }

    #[test]
    fn many_records_flow_onto_more_pages() {
        let mut data = sample();
        let one = data.reconciled[0].clone();
        data.reconciled = vec![one; 200];
        let pdf = render(&data);
        assert!(pdf.starts_with(b"%PDF"));
        assert!(page_count(&pdf) >= 3, "{}", page_count(&pdf));
    }

    #[test]
    fn text_is_win_ansi() {
        assert_eq!(
            win_ansi("a · b — c…"),
            vec![b'a', b' ', 0xB7, b' ', b'b', b' ', 0x97, b' ', b'c', 0x85]
        );
        assert_eq!(win_ansi("→ é"), vec![b'?', b' ', 0xE9]);
    }

    #[test]
    fn wraps_at_the_margin_and_breaks_overlong_words() {
        let runs = [Run {
            text: b"aaaa bbbb cccc".to_vec(),
            color: INK,
        }];
        let width = Font::Mono.width(b"aaaa bbbb", 10.0, 0.0);
        let lines = wrap(&runs, Font::Mono, 10.0, width);
        let texts: Vec<Vec<u8>> = lines
            .iter()
            .map(|l| l.iter().flat_map(|(t, _)| t.clone()).collect())
            .collect();
        assert_eq!(texts, vec![b"aaaa bbbb ".to_vec(), b"cccc".to_vec()]);

        let long = [Run {
            text: vec![b'x'; 30],
            color: INK,
        }];
        let lines = wrap(
            &long,
            Font::Mono,
            10.0,
            Font::Mono.width(&[b'x'; 10], 10.0, 0.0),
        );
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn the_header_date_is_utc_string() {
        assert_eq!(utc_string(&sample()), "Sat, 05 Dec 2026 08:00:00 GMT");
    }
}
