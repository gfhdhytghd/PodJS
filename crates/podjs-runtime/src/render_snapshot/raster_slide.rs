//! A pinned scene retains all clips, chrome, and resource revisions. Only the
//! two image commands change during contact. The renderer owns the buffer.
use super::*;
use pocketjs_core::spec::draw_op as op;

pub struct PodRasterSlide {
    words: Vec<u32>,
    quad: usize,
    len: usize,
    origin: [u32; 2],
    base_hash: u64,
    frame: u64,
    width: i32,
    previous: i32,
    next: i32,
}

impl PodRasterSlide {
    fn build(
        source: &[u32],
        current: i32,
        previous: i32,
        next: i32,
        width: i32,
        base_hash: u64,
        frame: u64,
    ) -> Option<Self> {
        if !(1..=4096).contains(&width) || current < 0 || previous < 0 && next < 0 {
            return None;
        }
        let mut found = None;
        let mut at = 0;
        while at < source.len() {
            let n = draw_texture_refs::command_len(&source[at..])?;
            let cmd = source.get(at..at.checked_add(n)?)?;
            if matches!(cmd[0], op::TEX_QUAD | op::TEX_QUAD_F32 | op::TEX_TRI)
                && cmd[1] == current as u32
            {
                if found.is_some() || cmd[0] == op::TEX_TRI {
                    return None;
                }
                found = Some((at, n));
            }
            at += n;
        }
        let (quad, len) = found?;
        let mut words = Vec::with_capacity(source.len() + len);
        words.extend_from_slice(&source[..quad + len]);
        words.extend_from_slice(&source[quad..]);
        let origin = [words[quad + 2], words[quad + 4]];
        Some(Self {
            words,
            quad,
            len,
            origin,
            base_hash,
            frame,
            width,
            previous,
            next,
        })
    }

    fn update(&mut self, dx: i32) -> PodDrawList {
        let (neighbor, side) = if dx > 0 {
            (self.previous, -1)
        } else {
            (self.next, 1)
        };
        let dx = if neighbor < 0 {
            0
        } else {
            dx.clamp(-self.width, self.width)
        };
        let second = self.quad + self.len;
        self.words[second + 1] = if neighbor < 0 {
            self.words[self.quad + 1]
        } else {
            neighbor as u32
        };
        for (pos, offset) in [(self.quad, dx), (second, dx + side * self.width)] {
            if self.words[pos] == op::TEX_QUAD_F32 {
                self.words[pos + 2] = (f32::from_bits(self.origin[0]) + offset as f32).to_bits();
                self.words[pos + 4] = (f32::from_bits(self.origin[1]) + offset as f32).to_bits();
            } else {
                let x = (self.origin[0] as i16 as i32 + offset).clamp(-32768, 32767);
                self.words[pos + 2] = self.origin[0] & 0xffff0000 | x as u16 as u32;
            }
        }
        let hash = (self.base_hash ^ (dx as u32 as u64)).wrapping_mul(0x100000001b3)
            ^ neighbor as u32 as u64;
        PodDrawList {
            words: self.words.as_ptr(),
            word_count: self.words.len(),
            content_hash: hash,
            frame_number: self.frame,
            changed: 1,
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pod_raster_slide_create(
    s: *const PodRenderSnapshot,
    current: i32,
    previous: i32,
    next: i32,
    width: i32,
) -> *mut PodRasterSlide {
    let Some(s) = (unsafe { s.as_ref() }) else {
        return std::ptr::null_mut();
    };
    let Some(texture) = s.resources.texture(current) else {
        return std::ptr::null_mut();
    };
    let compatible = |id| {
        if id >= 0
            && s.resources
                .texture(id)
                .is_some_and(|v| v.w == texture.w && v.h == texture.h)
        {
            id
        } else {
            -1
        }
    };
    let previous = compatible(previous);
    let next = compatible(next);
    // The service completion can publish the next page between two renderer
    // submissions. Reuse the adjacent page's identical image placement until
    // the new scene reaches the renderer. Clips and chrome stay in order.
    let build =
        |source| PodRasterSlide::build(&s.words, source, previous, next, width, s.hash, s.frame);
    let slide = build(current)
        .or_else(|| build(previous))
        .or_else(|| build(next));
    slide.map_or(std::ptr::null_mut(), |mut slide| {
        slide.words[slide.quad + 1] = current as u32;
        slide.base_hash = slide.base_hash.wrapping_mul(0x100000001b3) ^ current as u32 as u64;
        Box::into_raw(Box::new(slide))
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pod_raster_slide_update(
    s: *mut PodRasterSlide,
    dx: i32,
    out: *mut PodDrawList,
) -> i32 {
    match (unsafe { s.as_mut() }, unsafe { out.as_mut() }) {
        (Some(s), Some(out)) => {
            *out = s.update(dx);
            OK
        }
        _ => ERR_ARGUMENT,
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pod_raster_slide_destroy(s: *mut PodRasterSlide) {
    if !s.is_null() {
        drop(unsafe { Box::from_raw(s) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_surrounding_scene_and_moves_only_the_two_images() {
        let source = [
            op::SCISSOR,
            0,
            65537,
            op::TEX_QUAD,
            4,
            2,
            16,
            0,
            0,
            0,
            0,
            u32::MAX,
            op::SCISSOR_POP,
        ];
        let mut s = PodRasterSlide::build(&source, 4, 1, 7, 100, 11, 2).unwrap();
        let ptr = s.update(-12).words;
        assert_eq!(
            (s.words[5] as i16, s.words[14] as i16, s.words[13]),
            (-10, 90, 7)
        );
        assert_eq!(s.update(16).words, ptr);
        assert_eq!(
            (s.words[5] as i16, s.words[14] as i16, s.words[13]),
            (18, -82, 1)
        );
        assert_eq!(&s.words[..3], &source[..3]);
        assert_eq!(s.words.last(), source.last());
        assert!(PodRasterSlide::build(&source, 3, 1, 7, 100, 11, 2).is_none());
    }
}
