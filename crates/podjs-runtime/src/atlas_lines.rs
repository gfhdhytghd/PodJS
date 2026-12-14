//! Short labels with the same width provider as ui.measureText. Keep this
//! subset of line-break.ts deliberately small. Complex clusters, paragraphs
//! and long words with incremental probes stay on the portable path.
use super::utf16_length;
use pocket_ui_surface::UiSurface;
use rquickjs::{Ctx, Function, Object, String as JsString};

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
        if !matches!(c, ' '..='~'|'\u{4e00}'..='\u{9fff}')
            && !"，。？！：；、（）“”‘’【】《》…—·".contains(c)
        {
            return None;
        }
        let continued = word(c) && (word(previous) || previous == '/');
        let closing = previous != ' ' && "）】》’”、。，：；？！…%)]},.:;?!".contains(c);
        let opening = c != ' ' && "（《【‘“([{".contains(previous);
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

pub(super) fn mount<'js>(
    ctx: Ctx<'js>,
    pod: &Object<'js>,
    surface: UiSurface,
) -> rquickjs::Result<()> {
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
        assert_eq!(measured("   ", 1., 2, 0., width).unwrap(), [""]);
        assert_eq!(measured("甲a", 1., 1, 2., width).unwrap(), ["…"]);
        assert_eq!(measured("abcdef", 2., 2, 0., width).unwrap(), ["ab", "c…"]);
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
}
