//! Bounded atlas wrapping with the portable layout's exact cluster/space rules.
use pocket_ui_surface::UiSurface;
use rquickjs::{Array, Ctx, Exception, Function, Object, String as JsString, Value};
#[path = "atlas_lines.rs"]
mod atlas_lines;

fn whitespace(c: char) -> bool {
    matches!(c,'\u{9}'..='\u{d}'|'\u{20}'|'\u{a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
fn mark(c: char) -> bool {
    matches!(c,'\u{200d}'|'\u{fe0f}'|'\u{300}'..='\u{36f}'|'\u{1ab0}'..='\u{1aff}'|'\u{1dc0}'..='\u{1dff}'|'\u{20d0}'..='\u{20ff}')
}
pub fn wrap(
    text: &str,
    width: f64,
    scale: f64,
    tracking: f64,
    measure: impl Fn(&str) -> f64,
) -> Option<Vec<String>> {
    if text.encode_utf16().count() > 4096
        || !width.is_finite()
        || width <= 0.0
        || !scale.is_finite()
        || scale <= 0.0
        || !tracking.is_finite()
    {
        return None;
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines = Vec::new();
    for paragraph in normalized.split('\n') {
        if paragraph.is_empty() {
            lines.push(String::new());
            continue;
        }
        let mut ranges: Vec<(usize, usize)> = Vec::new();
        let mut previous = '\0';
        for (start, c) in paragraph.char_indices() {
            let end = start + c.len_utf8();
            if !ranges.is_empty() && (mark(c) || previous == '\u{200d}') {
                ranges.last_mut().unwrap().1 = end;
            } else {
                ranges.push((start, end));
            }
            previous = c;
        }
        let mut line = String::new();
        let mut pending = String::new();
        for (start, end) in ranges {
            let g = &paragraph[start..end];
            let has_space = g.chars().any(whitespace);
            // In ordinary clusters U+3000 is the sole intersection of ECMAScript
            // whitespace and the CJK scripts/range. Exotic ZWJ space clusters retain
            // the portable Unicode-property check instead of guessing script tables.
            if has_space && g.contains('\u{200d}') {
                return None;
            }
            let space = has_space && !g.contains('\u{3000}');
            let candidate = format!("{line}{pending}{g}");
            let spacing = if tracking == 0.0 {
                0.0
            } else {
                candidate.chars().count().saturating_sub(1) as f64 * tracking
            };
            if measure(&candidate) * scale + spacing > width && !line.is_empty() {
                lines.push(std::mem::take(&mut line));
                line.push_str(&pending);
                line.push_str(g);
                pending.clear();
                continue;
            }
            if space {
                pending.push_str(g);
            } else {
                line.push_str(&pending);
                line.push_str(g);
                pending.clear();
            }
        }
        line.push_str(&pending);
        lines.push(line);
    }
    Some(lines)
}
fn utf16_length(text: &JsString) -> Option<usize> {
    let mut units = 0;
    // Read the JS string's length before allocating a UTF-8 conversion buffer.
    let status = unsafe {
        rquickjs::qjs::JS_GetLength(text.ctx().as_raw().as_ptr(), text.as_raw(), &mut units)
    };
    if status < 0 { return None; }
    usize::try_from(units).ok()
}
pub fn mount<'js>(ctx: Ctx<'js>, pod: &Object<'js>, surface: UiSurface) -> rquickjs::Result<()> {
    atlas_lines::mount(ctx.clone(), pod, surface.clone())?;
    let batch_surface = surface.clone();
    pod.set(
        "measureAtlasTextBatch",
        Function::new(ctx.clone(), move |texts: Array, slot: i32| -> rquickjs::Result<_> {
            // Array::len assumes a tagged i32. A sparse JS array can have a
            // larger length even though this API only accepts eight entries.
            let length: Value = texts.as_object().get("length")?;
            let Some(length) = length.as_number().filter(|n| (0.0..=8.0).contains(n) && n.fract() == 0.0) else {
                return Err(Exception::throw_range(length.ctx(), "atlas batch requires at most eight entries"));
            };
            if !(0..=255).contains(&slot) {
                return Ok(None);
            }
            let count = length as usize;
            let mut bytes = 0;
            let mut runs = Vec::with_capacity(count);
            for index in 0..count {
                let value: Value = texts.get(index)?;
                let Some(text) = value.as_string() else { return Ok(None); };
                if !utf16_length(text).is_some_and(|units| units <= 4096 - bytes) {
                    return Ok(None);
                }
                let text = text.to_string()?;
                bytes += text.len();
                if bytes > 4096 {
                    return Ok(None);
                }
                runs.push(text);
            }
            batch_surface.ensure_font(slot as u8);
            Ok(Some(batch_surface.with_ui(|ui| {
                runs.iter().map(|s| ui.measure_text(s, slot as u8) as f64).collect::<Vec<_>>()
            })))
        })?,
    )?;
    pod.set(
        "wrapAtlasTextChunk",
        Function::new(
            ctx,
            move |text: JsString, slot: i32, width: f64, scale: f64, tracking: f64| {
                if !(0..=255).contains(&slot) || utf16_length(&text)? > 4096 {
                    return None;
                }
                let text = text.to_string().ok()?;
                surface.ensure_font(slot as u8);
                surface.with_ui(|ui| {
                    wrap(&text, width, scale, tracking, |s| {
                        ui.measure_text(s, slot as u8) as f64
                    })
                })
            },
        )?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atlas_batch_uses_the_same_measurement_provider_and_checks_limits() {
        let runtime = rquickjs::Runtime::new().unwrap();
        let context = rquickjs::Context::full(&runtime).unwrap();
        let surface = UiSurface::new((32., 32.));
        let mut atlas = Vec::new();
        atlas.extend_from_slice(&crate::spec::font_atlas::MAGIC.to_le_bytes());
        atlas.extend_from_slice(&3u16.to_le_bytes());
        atlas.extend_from_slice(&2u16.to_le_bytes());
        atlas.extend_from_slice(&[16, 24, 18, 24, 0, 0, 2, 0]);
        for (cp, gid, width) in [(65u32, 1u16, 7u8), (0xfffd, 0, 16)] {
            atlas.extend_from_slice(&cp.to_le_bytes());
            atlas.extend_from_slice(&gid.to_le_bytes());
            atlas.extend_from_slice(&[width, 0]);
        }
        atlas.resize(atlas.len() + 16 * 24 * 4 * 2, 11);
        assert!(surface.with_ui(|ui| ui.load_font_atlas(&atlas)));
        context.with(|ctx| {
            let pod = Object::new(ctx.clone()).unwrap();
            mount(ctx.clone(), &pod, surface.clone()).unwrap();
            ctx.globals().set("pod", pod).unwrap();
            let widths: Vec<f64> = ctx.eval("pod.measureAtlasTextBatch(['A', 'AA', ''], 0)").unwrap();
            assert_eq!(widths, [7., 14., 0.]);
            let rejected: bool = ctx.eval(
                "pod.measureAtlasTextBatch(['A'.repeat(4097)], 0) == null && pod.measureAtlasTextBatch(['A'], 256) == null"
            ).unwrap();
            assert!(rejected);
            let inline: bool = ctx.eval(r#"
                JSON.stringify(pod.measureAtlasRun("AAA",0,14,9))==="[0,0,2,14,3,7]" &&
                pod.measureAtlasRun("A",256,14,0)==null &&
                pod.measureAtlasRun("A".repeat(513),0,14,0)==null &&
                pod.measureAtlasRun("A",0,Infinity,0)==null &&
                pod.measureAtlasRun("A",0,14,-1)==null
            "#).unwrap();
            assert!(inline);
            let breaks: bool = ctx.eval(r#"
                JSON.stringify(pod.measureAtlasBreaks("A\nA A A",0,1,0,[7,29,50],1))==="[2,4,7]" &&
                JSON.stringify(pod.measureAtlasBreaks("A A A",0,1,0,[30],0))==="[3,5]" &&
                JSON.stringify(pod.measureAtlasBreaks("A A A",0,1,1,[30],0))==="[2,4,5]" &&
                pod.measureAtlasBreaks("AAA",0,1,0,[14],0)==null &&
                pod.measureAtlasBreaks("AA",0,1,0,[14],1)==null &&
                pod.measureAtlasBreaks("A",0,1,0,[],0)==null &&
                pod.measureAtlasBreaks("A",0,1,0,[Infinity],0)==null &&
                pod.measureAtlasBreaks("A",0,1,0,[NaN],0)==null &&
                pod.measureAtlasBreaks("A",0,1,0,new Array(2**32-1),0)==null &&
                pod.measureAtlasBreaks("A",0,1,0,new Array(65).fill(14),0)==null &&
                pod.measureAtlasBreaks("A\n".repeat(129),0,1,0,[14],0)==null &&
                pod.measureAtlasBreaks("A A A A A A A A\n".repeat(65),0,1,0,[300],0)==null &&
                pod.measureAtlasBreaks("A🙂",0,1,0,[14],0)==null
            "#).unwrap();
            assert!(breaks);
            let chunk_limits: bool = ctx.eval(r#"
                Array.isArray(pod.wrapAtlasTextChunk("A".repeat(4096),0,1024,1,0)) &&
                pod.wrapAtlasTextChunk("A".repeat(4097),0,1024,1,0)==null &&
                Array.isArray(pod.wrapAtlasTextChunk("😀".repeat(2048),0,1024,1,0)) &&
                pod.wrapAtlasTextChunk("😀".repeat(2049),0,1024,1,0)==null
            "#).unwrap();
            assert!(chunk_limits);
            let labels: bool = ctx.eval(r#"
                JSON.stringify(pod.measureAtlasLines("AAA",0,14,2,0)) === '["AA","A"]' &&
                pod.measureAtlasLines("A".repeat(257),0,30,2,0)==null &&
                pod.measureAtlasLines("A",0,30,5,0)==null &&
                pod.measureAtlasLines("A",-1,30,2,0)==null &&
                pod.measureAtlasLines("A",0,NaN,2,0)==null &&
                pod.measureAtlasLines("A",0,30,2,Infinity)==null &&
                pod.measureAtlasLines("\ud800",0,30,2,0)==null &&
                pod.measureAtlasLines("🌃",0,30,2,0)==null
            "#).unwrap();
            assert!(labels);
        });
    }

    #[test]
    fn atlas_batch_rejects_huge_sparse_arrays_before_element_access() {
        let runtime = rquickjs::Runtime::new().unwrap();
        let context = rquickjs::Context::full(&runtime).unwrap();
        context.with(|ctx| {
            let pod = Object::new(ctx.clone()).unwrap();
            mount(ctx.clone(), &pod, UiSurface::new((32., 32.))).unwrap();
            ctx.globals().set("pod", pod).unwrap();
            let rejected: bool = ctx.eval(r#"
                [2 ** 31, 2 ** 32 - 1, 9].every(length => {
                    const batch = new Array(length);
                    Object.defineProperty(batch, '0', {get() { throw new Error('read element'); }});
                    try { pod.measureAtlasTextBatch(batch, 0); }
                    catch (error) { return error instanceof RangeError; }
                    return false;
                })
            "#).unwrap();
            assert!(rejected);
        });
    }

    #[test]
    fn boundaries_spaces_clusters_and_rejection() {
        let measure = |s: &str| s.encode_utf16().count() as f64;
        assert_eq!(
            wrap("a b  c\r\n中　文🙂", 3.0, 1.0, 0.0, measure).unwrap(),
            vec!["a b", "  c", "中　文", "🙂"]
        );
        assert_eq!(
            wrap("a\u{200d}b", 1.0, 1.0, 0.0, measure).unwrap(),
            vec!["a\u{200d}b"]
        );
        assert!(wrap("中\u{200d} ", 3.0, 1.0, 0.0, measure).is_none());
        assert!(wrap(&"a".repeat(4097), 3.0, 1.0, 0.0, measure).is_none());
    }
}
