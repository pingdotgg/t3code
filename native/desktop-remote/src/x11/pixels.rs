//! Getting an X server's pixels into the screen buffer the session encodes from.

use crate::frame::BYTES_PER_PIXEL;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: usize,
    pub y: usize,
    pub width: usize,
    pub height: usize,
}

impl Rect {
    /// The smallest rectangle holding both.
    pub fn union(self, other: Rect) -> Rect {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        Rect {
            x,
            y,
            width: (self.x + self.width).max(other.x + other.width) - x,
            height: (self.y + self.height).max(other.y + other.height) - y,
        }
    }

    /// The part inside a `width` x `height` screen, if any.
    pub fn clip(self, width: usize, height: usize) -> Option<Rect> {
        let right = (self.x + self.width).min(width);
        let bottom = (self.y + self.height).min(height);
        (self.x < right && self.y < bottom).then(|| Rect {
            x: self.x,
            y: self.y,
            width: right - self.x,
            height: bottom - self.y,
        })
    }
}

#[derive(Clone, Copy, Debug)]
struct Channel {
    mask: u32,
    shift: u32,
    max: u32,
}

impl Channel {
    fn new(mask: u32) -> Option<Self> {
        let shift = mask.trailing_zeros();
        let max = mask.checked_shr(shift)?;
        // A channel is a run of one to sixteen bits.
        (max != 0 && max & (max + 1) == 0 && max <= 0xffff).then_some(Self { mask, shift, max })
    }

    fn of(self, pixel: u32) -> u8 {
        let value = (pixel & self.mask) >> self.shift;
        ((value * 0xff + self.max / 2) / self.max) as u8
    }
}

/// How the server lays out a pixel of the root window in a `ZPixmap` image.
#[derive(Clone, Copy, Debug)]
pub struct PixelFormat {
    bytes_per_pixel: usize,
    /// Rows are padded to a multiple of this many bytes.
    row_unit: usize,
    msb_first: bool,
    red: Channel,
    green: Channel,
    blue: Channel,
}

impl PixelFormat {
    /// None for layouts the helper does not read, such as palette screens.
    pub fn new(
        bits_per_pixel: u8,
        scanline_pad: u8,
        msb_first: bool,
        (red, green, blue): (u32, u32, u32),
    ) -> Option<Self> {
        if !matches!(bits_per_pixel, 16 | 24 | 32) || !matches!(scanline_pad, 8 | 16 | 32) {
            return None;
        }
        Some(Self {
            bytes_per_pixel: usize::from(bits_per_pixel / 8),
            row_unit: usize::from(scanline_pad / 8),
            msb_first,
            red: Channel::new(red)?,
            green: Channel::new(green)?,
            blue: Channel::new(blue)?,
        })
    }

    /// Whether a row is already BGRX, as on nearly every server.
    fn is_bgrx(&self) -> bool {
        self.bytes_per_pixel == BYTES_PER_PIXEL
            && !self.msb_first
            && (self.red.mask, self.green.mask, self.blue.mask) == (0xff_0000, 0xff00, 0xff)
    }

    fn row_bytes(&self, width: usize) -> usize {
        (width * self.bytes_per_pixel).div_ceil(self.row_unit) * self.row_unit
    }

    fn convert_row(&self, source: &[u8], target: &mut [u8]) {
        for (pixel, bgrx) in source
            .chunks_exact(self.bytes_per_pixel)
            .zip(target.as_chunks_mut::<BYTES_PER_PIXEL>().0)
        {
            let mut bytes = [0u8; 4];
            let value = if self.msb_first {
                bytes[4 - pixel.len()..].copy_from_slice(pixel);
                u32::from_be_bytes(bytes)
            } else {
                bytes[..pixel.len()].copy_from_slice(pixel);
                u32::from_le_bytes(bytes)
            };
            *bgrx = [
                self.blue.of(value),
                self.green.of(value),
                self.red.of(value),
                0,
            ];
        }
    }
}

/// Copies an image of `rect` into the screen buffer. True if it changed anything; None if the
/// image is not the size the rectangle calls for.
pub fn blit(
    format: &PixelFormat,
    image: &[u8],
    rect: Rect,
    screen: &mut [u8],
    screen_width: usize,
) -> Option<bool> {
    let row_bytes = format.row_bytes(rect.width);
    if rect.width == 0 || image.len() < row_bytes * rect.height {
        return None;
    }
    let mut converted = vec![0; rect.width * BYTES_PER_PIXEL];
    let mut changed = false;
    for (row, source) in image.chunks_exact(row_bytes).take(rect.height).enumerate() {
        let start = ((rect.y + row) * screen_width + rect.x) * BYTES_PER_PIXEL;
        let target = screen.get_mut(start..start + rect.width * BYTES_PER_PIXEL)?;
        let source = if format.is_bgrx() {
            &source[..rect.width * BYTES_PER_PIXEL]
        } else {
            format.convert_row(source, &mut converted);
            &converted
        };
        if target != source {
            target.copy_from_slice(source);
            changed = true;
        }
    }
    Some(changed)
}

/// The pointer's picture: premultiplied ARGB, as XFIXES reports it.
pub struct Cursor {
    pub width: usize,
    pub height: usize,
    pub hot_x: i32,
    pub hot_y: i32,
    pub pixels: Vec<u32>,
}

/// The screen pixels a drawn cursor covers, to put back before the next capture.
pub struct Underlay {
    rect: Rect,
    pixels: Vec<u8>,
}

/// Draws the cursor with its hot spot at (`x`, `y`). None if no part of it is on the screen.
pub fn draw_cursor(
    screen: &mut [u8],
    screen_width: usize,
    screen_height: usize,
    cursor: &Cursor,
    x: i32,
    y: i32,
) -> Option<Underlay> {
    if cursor.pixels.len() < cursor.width * cursor.height {
        return None;
    }
    let left = i64::from(x) - i64::from(cursor.hot_x);
    let top = i64::from(y) - i64::from(cursor.hot_y);
    let clamp = |value: i64, edge: usize| value.clamp(0, edge as i64) as usize;
    let rect = Rect {
        x: clamp(left, screen_width),
        y: clamp(top, screen_height),
        width: 0,
        height: 0,
    };
    let rect = Rect {
        width: clamp(left + cursor.width as i64, screen_width) - rect.x,
        height: clamp(top + cursor.height as i64, screen_height) - rect.y,
        ..rect
    };
    if rect.width == 0 || rect.height == 0 {
        return None;
    }
    let mut saved = Vec::with_capacity(rect.width * rect.height * BYTES_PER_PIXEL);
    for row in 0..rect.height {
        let start = ((rect.y + row) * screen_width + rect.x) * BYTES_PER_PIXEL;
        let target = &mut screen[start..start + rect.width * BYTES_PER_PIXEL];
        saved.extend_from_slice(target);
        let cursor_row = (rect.y + row) as i64 - top;
        let cursor_column = rect.x as i64 - left;
        let source = (cursor_row * cursor.width as i64 + cursor_column) as usize;
        for (bgrx, argb) in target
            .as_chunks_mut::<BYTES_PER_PIXEL>()
            .0
            .iter_mut()
            .zip(&cursor.pixels[source..source + rect.width])
        {
            let [blue, green, red, alpha] = argb.to_le_bytes();
            let keep = 0xff - u32::from(alpha);
            for (under, over) in bgrx.iter_mut().zip([blue, green, red]) {
                let blended = u32::from(over) + (u32::from(*under) * keep + 0x7f) / 0xff;
                *under = blended.min(0xff) as u8;
            }
        }
    }
    Some(Underlay {
        rect,
        pixels: saved,
    })
}

pub fn restore(screen: &mut [u8], screen_width: usize, underlay: &Underlay) {
    let row_bytes = underlay.rect.width * BYTES_PER_PIXEL;
    for (row, saved) in underlay.pixels.chunks_exact(row_bytes).enumerate() {
        let start = ((underlay.rect.y + row) * screen_width + underlay.rect.x) * BYTES_PER_PIXEL;
        if let Some(target) = screen.get_mut(start..start + row_bytes) {
            target.copy_from_slice(saved);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BGRX: (u32, u32, u32) = (0xff_0000, 0xff00, 0xff);

    #[test]
    fn joins_and_clips_rectangles() {
        let a = Rect {
            x: 10,
            y: 20,
            width: 5,
            height: 5,
        };
        let b = Rect {
            x: 12,
            y: 0,
            width: 100,
            height: 22,
        };
        assert_eq!(
            a.union(b),
            Rect {
                x: 10,
                y: 0,
                width: 102,
                height: 25
            }
        );
        assert_eq!(
            a.union(b).clip(50, 10),
            Some(Rect {
                x: 10,
                y: 0,
                width: 40,
                height: 10
            })
        );
        assert_eq!(a.clip(10, 100), None);
    }

    #[test]
    fn copies_native_rows_and_reports_change() {
        let format = PixelFormat::new(32, 32, false, BGRX).unwrap();
        let mut screen = vec![0; 4 * 3 * BYTES_PER_PIXEL];
        let image = [1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 0];
        let rect = Rect {
            x: 1,
            y: 1,
            width: 2,
            height: 2,
        };
        assert_eq!(blit(&format, &image, rect, &mut screen, 4), Some(true));
        assert_eq!(screen[(4 + 1) * 4..(4 + 3) * 4], image[..8]);
        assert_eq!(screen[(8 + 1) * 4..(8 + 3) * 4], image[8..]);
        assert_eq!(screen[..16], [0; 16]);
        // The same picture again is no change.
        assert_eq!(blit(&format, &image, rect, &mut screen, 4), Some(false));
        // A short reply or a rectangle off the screen is refused, not read out of bounds.
        assert_eq!(blit(&format, &image[..15], rect, &mut screen, 4), None);
        let off_screen = Rect { y: 2, ..rect };
        assert_eq!(blit(&format, &image, off_screen, &mut screen, 4), None);
    }

    #[test]
    fn converts_other_pixel_layouts() {
        // 16-bit 5-6-5, rows padded to four bytes.
        let format = PixelFormat::new(16, 32, false, (0xf800, 0x07e0, 0x001f)).unwrap();
        let mut screen = vec![0xaa; 3 * BYTES_PER_PIXEL];
        let image = [0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0xee, 0xee];
        let rect = Rect {
            x: 0,
            y: 0,
            width: 3,
            height: 1,
        };
        assert_eq!(blit(&format, &image, rect, &mut screen, 3), Some(true));
        assert_eq!(screen, [0, 0, 0xff, 0, 0, 0xff, 0, 0, 0xff, 0, 0, 0]);

        // 32-bit big-endian with red in the low byte.
        let format = PixelFormat::new(32, 32, true, (0xff, 0xff00, 0xff_0000)).unwrap();
        let mut screen = vec![0; BYTES_PER_PIXEL];
        let rect = Rect {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        };
        assert_eq!(
            blit(&format, &[0, 30, 20, 10], rect, &mut screen, 1),
            Some(true)
        );
        assert_eq!(screen, [30, 20, 10, 0]);
    }

    #[test]
    fn refuses_layouts_it_cannot_read() {
        assert!(PixelFormat::new(8, 32, false, (0, 0, 0)).is_none());
        assert!(PixelFormat::new(32, 32, false, (0, 0xff00, 0xff)).is_none());
        assert!(PixelFormat::new(32, 32, false, (0xf0f_0000, 0xff00, 0xff)).is_none());
        assert!(PixelFormat::new(32, 1, false, BGRX).is_none());
    }

    #[test]
    fn draws_the_cursor_and_puts_the_screen_back() {
        let (width, height) = (4, 3);
        let original: Vec<u8> = (0..(width * height * BYTES_PER_PIXEL) as u8).collect();
        let mut screen = original.clone();
        let cursor = Cursor {
            width: 2,
            height: 2,
            hot_x: 1,
            hot_y: 1,
            // Opaque red, clear, half white, opaque blue.
            pixels: vec![0xffff_0000, 0, 0x8080_8080, 0xff00_00ff],
        };
        let underlay = draw_cursor(&mut screen, width, height, &cursor, 2, 1).unwrap();
        // The cursor's top-left lands on (1, 0).
        assert_eq!(screen[4..8], [0, 0, 0xff, 7]);
        assert_eq!(screen[8..12], original[8..12]);
        let under = &original[(width + 1) * 4..];
        let half = |value: u8| 0x80 + ((u32::from(value) * 0x7f + 0x7f) / 0xff) as u8;
        assert_eq!(
            screen[(width + 1) * 4..(width + 1) * 4 + 3],
            [half(under[0]), half(under[1]), half(under[2])]
        );
        assert_eq!(screen[(width + 2) * 4..(width + 2) * 4 + 3], [0xff, 0, 0]);
        restore(&mut screen, width, &underlay);
        assert_eq!(screen, original);
    }

    #[test]
    fn clips_a_cursor_at_the_screen_edge() {
        let mut screen = vec![0; 2 * 2 * BYTES_PER_PIXEL];
        let cursor = Cursor {
            width: 2,
            height: 2,
            hot_x: 0,
            hot_y: 0,
            pixels: vec![0xff00_00ff, 0xff00_ff00, 0xffff_0000, 0xffff_ffff],
        };
        // Only the cursor's bottom-right pixel is on the screen.
        let underlay = draw_cursor(&mut screen, 2, 2, &cursor, -1, -1).unwrap();
        assert_eq!(screen[..4], [0xff, 0xff, 0xff, 0]);
        assert_eq!(screen[4..], [0; 12]);
        restore(&mut screen, 2, &underlay);
        assert_eq!(screen, [0; 16]);
        // Only its top-left pixel is.
        draw_cursor(&mut screen, 2, 2, &cursor, 1, 1).unwrap();
        assert_eq!(screen[12..], [0xff, 0, 0, 0]);
        assert!(draw_cursor(&mut screen, 2, 2, &cursor, 2, 0).is_none());
        assert!(draw_cursor(&mut screen, 2, 2, &cursor, -2, 0).is_none());
        let short = Cursor {
            pixels: vec![0; 3],
            ..cursor
        };
        assert!(draw_cursor(&mut screen, 2, 2, &short, 0, 0).is_none());
    }
}
