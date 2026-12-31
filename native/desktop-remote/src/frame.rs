//! Platform-neutral picture handling. Every adapter keeps its screen as BGRX rows, which is what
//! X11 and GDI hand back natively and what the encoder takes without a conversion.

use jpeg_encoder::{ColorType, Encoder, EncodingError};

pub const BYTES_PER_PIXEL: usize = 4;
pub const HEADER_BYTES: usize = 12;
const JPEG_QUALITY: u8 = 75;

/// The size a `width` x `height` screen is sent at under a viewer's cap: never enlarged, and
/// shrunk with its aspect ratio kept.
pub fn scaled_size(width: u16, height: u16, (max_width, max_height): (u16, u16)) -> (u16, u16) {
    let scale = (f64::from(max_width) / f64::from(width))
        .min(f64::from(max_height) / f64::from(height))
        .min(1.0);
    let fit = |edge: u16| ((f64::from(edge) * scale).round() as u16).clamp(1, edge);
    (fit(width), fit(height))
}

/// Shrinks BGRX `source` into `target`, averaging the source pixels under each target pixel so
/// small text stays readable. `target_width` and `target_height` must not exceed the source's.
pub fn downscale(
    source: &[u8],
    source_width: usize,
    source_height: usize,
    target_width: usize,
    target_height: usize,
    target: &mut Vec<u8>,
) {
    target.clear();
    target.resize(target_width * target_height * BYTES_PER_PIXEL, 0xff);
    let spans: Vec<(usize, usize)> = (0..target_width)
        .map(|x| {
            (
                x * source_width / target_width * BYTES_PER_PIXEL,
                (x + 1) * source_width / target_width * BYTES_PER_PIXEL,
            )
        })
        .collect();
    // A whole 8K screen under one target pixel sums past what a `u32` holds.
    let mut sums = vec![0u64; target_width * 3];
    for (y, target_row) in target
        .chunks_exact_mut(target_width * BYTES_PER_PIXEL)
        .enumerate()
    {
        let first_row = y * source_height / target_height;
        let last_row = (y + 1) * source_height / target_height;
        sums.fill(0);
        for row in source
            .chunks_exact(source_width * BYTES_PER_PIXEL)
            .take(last_row)
            .skip(first_row)
        {
            for (sum, (start, end)) in sums.as_chunks_mut::<3>().0.iter_mut().zip(&spans) {
                for pixel in row[*start..*end].as_chunks::<BYTES_PER_PIXEL>().0 {
                    sum[0] += u64::from(pixel[0]);
                    sum[1] += u64::from(pixel[1]);
                    sum[2] += u64::from(pixel[2]);
                }
            }
        }
        let rows = (last_row - first_row) as u64;
        for ((pixel, sum), (start, end)) in target_row
            .as_chunks_mut::<BYTES_PER_PIXEL>()
            .0
            .iter_mut()
            .zip(sums.as_chunks::<3>().0)
            .zip(&spans)
        {
            let count = rows * ((end - start) / BYTES_PER_PIXEL) as u64;
            pixel[0] = ((sum[0] + count / 2) / count) as u8;
            pixel[1] = ((sum[1] + count / 2) / count) as u8;
            pixel[2] = ((sum[2] + count / 2) / count) as u8;
        }
    }
}

/// One message of the helper's stdout: three big-endian `u32`s (JPEG byte count, then the
/// screen's native width and height, which pointer coordinates are in), then the JPEG.
pub fn encode(
    pixels: &[u8],
    width: u16,
    height: u16,
    native: (u16, u16),
) -> Result<Vec<u8>, EncodingError> {
    let mut message = vec![0; HEADER_BYTES];
    Encoder::new(&mut message, JPEG_QUALITY).encode(pixels, width, height, ColorType::Bgra)?;
    let jpeg_bytes = (message.len() - HEADER_BYTES) as u32;
    message[0..4].copy_from_slice(&jpeg_bytes.to_be_bytes());
    message[4..8].copy_from_slice(&u32::from(native.0).to_be_bytes());
    message[8..12].copy_from_slice(&u32::from(native.1).to_be_bytes());
    Ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_the_sent_size_without_enlarging_or_distorting() {
        assert_eq!(scaled_size(1920, 1080, (4000, 4000)), (1920, 1080));
        assert_eq!(scaled_size(1920, 1080, (960, 4000)), (960, 540));
        assert_eq!(scaled_size(1920, 1080, (4000, 270)), (480, 270));
        assert_eq!(scaled_size(3840, 1080, (1280, 720)), (1280, 360));
        // A cap far below the screen still leaves a picture.
        assert_eq!(scaled_size(4000, 10, (1, 1)), (1, 1));
    }

    #[test]
    fn averages_the_pixels_under_each_target_pixel() {
        // 4x2: a dark and a light half, each 2x2.
        let mut source = Vec::new();
        for _row in 0..2 {
            source.extend_from_slice(&[0, 10, 20, 0, 2, 12, 22, 0]);
            source.extend_from_slice(&[200, 100, 50, 0, 202, 102, 52, 0]);
        }
        let mut target = vec![7; 3];
        downscale(&source, 4, 2, 2, 1, &mut target);
        assert_eq!(target, [1, 11, 21, 0xff, 201, 101, 51, 0xff]);
    }

    #[test]
    fn covers_every_source_pixel_at_uneven_ratios() {
        // A white screen must stay white wherever the spans fall.
        let source = vec![0xff; 7 * 5 * BYTES_PER_PIXEL];
        let mut target = Vec::new();
        downscale(&source, 7, 5, 3, 2, &mut target);
        assert_eq!(target, vec![0xff; 3 * 2 * BYTES_PER_PIXEL]);
        // An 8K screen under the smallest cap is one pixel of 33 million.
        let source = vec![0xff; 7680 * 4320 * BYTES_PER_PIXEL];
        downscale(&source, 7680, 4320, 1, 1, &mut target);
        assert_eq!(target, [0xff; BYTES_PER_PIXEL]);
    }

    #[test]
    fn frames_a_jpeg_behind_its_header() {
        let pixels = vec![0x80; 16 * 8 * BYTES_PER_PIXEL];
        let message = encode(&pixels, 16, 8, (1920, 1080)).unwrap();
        let jpeg_bytes = u32::from_be_bytes(message[0..4].try_into().unwrap()) as usize;
        assert_eq!(jpeg_bytes, message.len() - HEADER_BYTES);
        assert_eq!(u32::from_be_bytes(message[4..8].try_into().unwrap()), 1920);
        assert_eq!(u32::from_be_bytes(message[8..12].try_into().unwrap()), 1080);
        let jpeg = &message[HEADER_BYTES..];
        assert_eq!(jpeg[..2], [0xff, 0xd8]);
        assert_eq!(jpeg[jpeg.len() - 2..], [0xff, 0xd9]);
    }
}
