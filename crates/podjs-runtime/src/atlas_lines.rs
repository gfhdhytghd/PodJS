//! Short labels with the same width provider as ui.measureText. Keep this
//! subset of line-break.ts deliberately small. Complex clusters, paragraphs
//! and long words with incremental probes stay on the portable path.
use super::utf16_length;
use pocket_ui_surface::UiSurface;
use rquickjs::{Array, Ctx, Function, Object, String as JsString, Value};

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || "'-_@#&=+~*$^|\\".contains(c)
}

// For this subset each character is exactly one UTF-16 unit and one
// grapheme. Reject the entire input before asking the font for any widths.
fn boundaries(text: &str) -> Option<Vec<usize>> {
    let mut ends = Vec::new();
    let mut previous = ' ';
    let mut count = 0;
    for (i, c) in text.char_indices() {
        // Match the guest's CJK boundaries and closing/opening sets. Keep
        // ideographic spaces and combining sequences on the portable path.
        if !matches!(c, ' '..='~'|'\u{3001}'..='\u{3029}'|'\u{3030}'..='\u{303f}'|'\u{3041}'..='\u{3096}'|
            '\u{309d}'..='\u{309f}'|'\u{30a0}'..='\u{30ff}'|'\u{3400}'..='\u{4dbf}'|
            '\u{4e00}'..='\u{9fff}'|'\u{ac00}'..='\u{d7a3}'|'\u{ff01}'..='\u{ffef}')
            && !"“”‘’…‥—·«»".contains(c)
        {
            return None;
        }
        let continued = word(c) && (word(previous) || previous == '/');
        let closing = previous != ' ' && "）〕］｝〉》」』】〙〗〟’”｠»、。，．：；？！…‥・ー々〻ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ%％)]},.:;?!".contains(c);
        let opening = c != ' ' && "（〔［｛〈《「『【〘〖〝‘“｟«([{".contains(previous);
        if i > 0 && !(continued || closing || opening) {
            ends.push(i);
            count = 0;
        }
        count += 1;
        if count > 16 {
            return None;
        }
        previous = c;
    }
    if !text.is_empty() {
        ends.push(text.len());
    }
    Some(ends)
}

fn wrap(
    text: &str,
    ends: &[usize],
    width: f64,
    limit: usize,
    measure: &impl Fn(&str) -> f64,
) -> Vec<String> {
    let mut lines = Vec::new();
    let (mut start, mut at) = (0, 0);
    for &end in ends {
        let space = &text[at..end] == " ";
        if start == at && space {
            start = end;
        } else if measure(&text[start..end]) > width {
            if start < at {
                lines.push(text[start..at].trim_end_matches(' ').to_owned());
                if lines.len() == limit {
                    return lines;
                }
                start = at;
                if space || measure(&text[at..end]) <= width {
                    if space {
                        start = end;
                    }
                    at = end;
                    continue;
                }
            }
            // An oversized unit still makes progress, one grapheme at a time.
            for (offset, c) in text[at..end].char_indices() {
                let i = at + offset;
                if i > start && measure(&text[start..i + c.len_utf8()]) > width {
                    lines.push(text[start..i].to_owned());
                    if lines.len() == limit {
                        return lines;
                    }
                    start = i;
                }
            }
        }
        at = end;
    }
    if start < text.len() || lines.is_empty() {
        lines.push(text[start..].trim_end_matches(' ').to_owned());
    }
    lines
}

fn measured(
    text: &str,
    width: f64,
    max: usize,
    indent: f64,
    measure: impl Fn(&str) -> f64,
) -> Option<Vec<String>> {
    let ends = boundaries(text)?;
    let mut lines = if indent > 0.0 {
        // measuredLines indexes its tail by the length of the trimmed first
        // line. Leading spaces would shift that index into another character.
        if text.starts_with(' ') {
            return None;
        }
        let mut first = wrap(text, &ends, (width - indent).max(1.0), 1, &measure);
        let rest = &text[first[0].len()..];
        if !rest.is_empty() {
            first.extend(wrap(rest, &boundaries(rest)?, width, max + 1, &measure));
        }
        first
    } else {
        wrap(text, &ends, width, max + 1, &measure)
    };
    if lines.len() > max {
        lines.truncate(max);
        let last = lines.last_mut()?;
        let available = if max == 1 { width - indent } else { width };
        while !last.is_empty() {
            last.push('…');
            let fits = measure(last) <= available;
            last.pop();
            if fits {
                break;
            }
            last.pop();
        }
        last.push('…');
    }
    Some(lines)
}

// Keep line widths and page geometry in the caller. The width sequence may
// start with the remaining lines on a previous page, then repeat from restart.
// Return exclusive UTF-16 ends, including an LF consumed with the previous row.
// The same probe order as the scalar paginator matters for negative tracking.
fn line_ends(
    text: &str,
    widths: &[f64],
    restart: usize,
    scale: f64,
    tracking: f64,
    measure: impl Fn(&str) -> f64,
) -> Option<Vec<u32>> {
    let mut result = Vec::new();
    let mut row = 0;
    let mut position = 0;
    let mut last = 8;
    for part in text.split_inclusive('\n') {
        let paragraph = part.strip_suffix('\n').unwrap_or(part);
        if paragraph.is_empty() {
            return None;
        }
        let ends = boundaries(paragraph)?;
        let mut at = 0;
        let mut start = 0;
        while at < ends.len() {
            if result.len() == 128 {
                return None;
            }
            let width = widths[row];
            let first = paragraph[start..].chars().next()?;
            if measure(&paragraph[start..start + first.len_utf8()]) * scale > width {
                return None; // The caller may need to move to a wider chord.
            }
            let fits = |count: usize| {
                let s = &paragraph[start..ends[at + count - 1]];
                let extra = if tracking == 0.0 {
                    0.0
                } else {
                    (s.chars().count() - 1) as f64 * tracking
                };
                measure(s) * scale + extra <= width
            };
            let mut low = 0;
            let mut high = (ends.len() - at).min(256);
            let estimate = high.min(last);
            if fits(estimate) {
                low = estimate;
                while low < high {
                    let next = (low * 2).min(high);
                    if fits(next) {
                        low = next;
                    } else {
                        high = next - 1;
                        break;
                    }
                }
            } else {
                high = estimate - 1;
            }
            while low < high {
                let mid = (low + high).div_ceil(2);
                if fits(mid) {
                    low = mid;
                } else {
                    high = mid - 1;
                }
            }
            if low == 0 {
                return None; // Hard wraps use the caller's grapheme splitter.
            }
            at += low;
            last = low;
            let end = ends[at - 1];
            position += paragraph[start..end].chars().count() as u32;
            if end == paragraph.len() && part.len() != end {
                position += 1;
            }
            result.push(position);
            start = end;
            row += 1;
            if row == widths.len() {
                row = restart;
            }
        }
    }
    (!result.is_empty()).then_some(result)
}

/// A single-color inline run. Return UTF-16 end offsets paired with
/// measured widths. A leading (0, 0) moves the first character to the
/// next line. Prefix measurement preserves shaping and fractional widths.
fn inline_run(
    text: &str,
    width: f64,
    mut left: f64,
    measure: impl Fn(&str) -> f64,
) -> Option<Vec<f64>> {
    if text.is_empty() || text.contains(['\r', '\n']) {
        return None;
    }
    let mut rows = Vec::new();
    let mut start = 0;
    let mut units = 0usize;
    let mut previous = 0.;
    for (index, c) in text.char_indices() {
        let end = index + c.len_utf8();
        let mut measured = measure(&text[start..end]);
        // Match the guest's addition order around fractional wrap thresholds.
        let x = left + previous;
        if x > 0. && x + (measured - previous) > width {
            if rows.len() >= 254 {
                return None;
            }
            rows.extend([units as f64, previous]);
            if index != start {
                measured = measure(&text[index..end]);
            }
            left = 0.;
            start = index;
        }
        previous = measured;
        units += c.len_utf16();
    }
    rows.extend([units as f64, previous]);
    Some(rows)
}

pub(super) fn mount<'js>(
    ctx: Ctx<'js>,
    pod: &Object<'js>,
    surface: UiSurface,
) -> rquickjs::Result<()> {
    let inline_surface = surface.clone();
    pod.set(
        "measureAtlasRun",
        Function::new(
            ctx.clone(),
            move |text: JsString, slot: i32, width: f64, left: f64| {
                if !(0..=255).contains(&slot)
                    || !(1.0..=1024.0).contains(&width)
                    || !(0.0..=1024.0).contains(&left)
                    || utf16_length(&text)? > 512
                {
                    return None;
                }
                let text = text.to_string().ok()?;
                inline_surface.ensure_font(slot as u8);
                inline_surface.with_ui(|ui| {
                    inline_run(&text, width, left, |s| {
                        ui.measure_text(s, slot as u8) as f64
                    })
                })
            },
        )?,
    )?;
    let page_surface = surface.clone();
    pod.set(
        "measureAtlasBreaks",
        Function::new(
            ctx.clone(),
            move |text: JsString,
                  slot: i32,
                  scale: f64,
                  tracking: f64,
                  widths: Array,
                  restart: i32|
                  -> rquickjs::Result<Option<Vec<u32>>> {
                if !(0..=255).contains(&slot)
                    || !(0.01..=64.0).contains(&scale)
                    || !(-128.0..=128.0).contains(&tracking)
                    || !utf16_length(&text).is_some_and(|n| (1..=1024).contains(&n))
                {
                    return Ok(None);
                }
                // Read JS accessors before entering the UI borrow. A sparse
                // array's length can exceed the signed QuickJS length tag.
                let n: Value = widths.as_object().get("length")?;
                let Some(n) = n
                    .as_int()
                    .filter(|n| (1..=64).contains(n) && (0..*n).contains(&restart))
                else {
                    return Ok(None);
                };
                let mut values = Vec::with_capacity(n as usize);
                for i in 0..n {
                    let item: Value = widths.get(i as usize)?;
                    let Some(w) = item.as_number().filter(|v| (0.01..=1024.0).contains(v)) else {
                        return Ok(None);
                    };
                    values.push(w);
                }
                let Ok(text) = text.to_string() else {
                    return Ok(None);
                };
                page_surface.ensure_font(slot as u8);
                Ok(page_surface.with_ui(|ui| {
                    line_ends(&text, &values, restart as usize, scale, tracking, |s| {
                        ui.measure_text(s, slot as u8) as f64
                    })
                }))
            },
        )?,
    )?;
    pod.set(
        "measureAtlasLines",
        Function::new(
            ctx,
            move |text: JsString, slot: i32, width: f64, max: i32, indent: f64| {
                if !(0..=255).contains(&slot)
                    || !(1..=4).contains(&max)
                    || !(1.0..=1024.0).contains(&width)
                    || !(0.0..=1024.0).contains(&indent)
                    || utf16_length(&text)? > 256
                {
                    return None;
                }
                let text = text.to_string().ok()?;
                surface.ensure_font(slot as u8);
                surface.with_ui(|ui| {
                    measured(&text, width, max as usize, indent, |s| {
                        ui.measure_text(s, slot as u8) as f64
                    })
                })
            },
        )?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_run_preserves_kerning_surrogates_and_an_occupied_first_line() {
        let measure =
            |s: &str| 10. * s.chars().count() as f64 - if s.starts_with("AV") { 2. } else { 0. };
        assert_eq!(
            inline_run("AV😀B", 19., 13., measure).unwrap(),
            [0., 0., 2., 18., 4., 10., 5., 10.]
        );
        assert_eq!(inline_run(" a", 20., 0., measure).unwrap(), [2., 20.]);
        assert_eq!(inline_run("甲", 1., 0., measure).unwrap(), [1., 10.]);
        assert!(inline_run("a\nb", 20., 0., measure).is_none());
        assert!(inline_run(&"a".repeat(129), 1., 0., measure).is_none());
    }
    fn width(s: &str) -> f64 {
        s.chars().count() as f64
    }

    #[test]
    fn short_labels_follow_portable_break_and_ellipsis_rules() {
        assert_eq!(
            measured("甲（乙）丙。丁", 4., 2, 0., width).unwrap(),
            ["甲（乙）", "丙。丁"]
        );
        assert_eq!(
            measured("abc/def g", 5., 2, 0., width).unwrap(),
            ["abc", "/def…"]
        );
        assert_eq!(
            measured("甲乙丙丁戊己庚辛", 4., 2, 1., width).unwrap(),
            ["甲乙丙", "丁戊己…"]
        );
        assert_eq!(measured("a bc", 3., 2, 0., width).unwrap(), ["a", "bc"]);
        assert_eq!(
            measured("甲乙＃旅行", 3., 2, 0., width).unwrap(),
            ["甲乙＃", "旅行"]
        );
        assert_eq!(
            measured("가「カッ」乙", 5., 2, 0., width).unwrap(),
            ["가「カッ」", "乙"]
        );
        assert_eq!(
            measured("ＡＢＣＤ", 3., 2, 0., width).unwrap(),
            ["ＡＢＣ", "Ｄ"]
        );
        assert_eq!(measured("   ", 1., 2, 0., width).unwrap(), [""]);
        assert_eq!(measured("甲a", 1., 1, 2., width).unwrap(), ["…"]);
        assert_eq!(measured("abcdef", 2., 2, 0., width).unwrap(), ["ab", "c…"]);
    }

    #[test]
    fn combining_tone_marks_keep_the_readers_grapheme_tracking() {
        // Tracking is applied between grapheme clusters, not between scalars.
        for mark in '\u{302a}'..='\u{302f}' {
            let text = format!("甲{mark}乙丙丁戊己庚辛壬癸子丑寅卯辰");
            assert!(
                line_ends(&text, &[30.], 0, 1., 2., |_| 28.).is_none(),
                "{mark:?}"
            );
        }
        assert!(boundaries("甲\u{3029}乙\u{3030}").is_some());
    }

    #[test]
    fn unsupported_runs_use_portable_layout_before_measuring() {
        for s in [
            "e\u{301}",
            "中✈️",
            "hello\nworld",
            "foo\tbar",
            "👨‍👩‍👧‍👦",
            "א",
            "אב",
            "م",
            "a1234567890123456",
            " 甲",
        ] {
            assert!(measured(s, 8., 2, 1., |_| panic!("unexpected width probe")).is_none());
        }
    }

    #[test]
    fn page_breaks_follow_variable_widths_tracking_and_consumed_newlines() {
        let width = |s: &str| s.chars().count() as f64;
        assert_eq!(
            line_ends("甲乙丙丁戊己庚辛壬癸", &[1., 3., 2.], 1, 1., 0., width).unwrap(),
            [1, 4, 6, 9, 10]
        );
        assert_eq!(
            line_ends("甲乙\n丙丁戊\n", &[5.], 0, 2., 1., width).unwrap(),
            [3, 5, 7]
        );
        for s in ["", "一\n\n二", "12345", "e\u{301}", "🇨🇳", "🏠", "A\tB"] {
            assert!(line_ends(s, &[2.], 0, 1., 0., width).is_none());
        }
        assert!(line_ends("一", &[1.], 0, 2., 0., width).is_none());
        assert!(line_ends(&"一".repeat(129), &[1.], 0, 1., 0., width).is_none());
    }
}
