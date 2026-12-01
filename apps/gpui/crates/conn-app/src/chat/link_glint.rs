//! A press on a link in chat text sends a soft sheen through the link's own words, rippling out
//! both ways from the press, so the click shows at once even when what it opens takes a moment.
//! Ported from Threadbear's `gpui-base/src/text/link_glint.rs` (`0f41a79510`, `f0412b2baa`,
//! `56ebc54fdf`).
//!
//! It draws over the words and never lays them out again: the link's text is shaped again in a
//! lighter color (the shaping cache ignores color) and painted through thin vertical masks, each
//! a little less lit towards the band's edges. The colors are mixed solid ([`lit`]): see-through
//! text over the same text did not show on Threadbear's Linux build. One link glints at a time,
//! for 100 ms (no UI animation runs longer), and nothing plays with Reduce Motion on.

use std::ops::Range;
use std::time::{Duration, Instant};

use gpui_kit::{
    App, Bounds, ContentMask, Global, Hsla, Pixels, Point, Rgba, SharedString, TextRun, Window,
    point, px,
};

/// How long the ripple takes to leave a link.
const DURATION: Duration = Duration::from_millis(100);
/// How many strips the band is painted in; more is a smoother edge.
const STRIPS: usize = 10;
/// The most the whole link lightens, at the middle of the glint.
const LIFT: f32 = 0.5;

pub(super) struct LinkGlint {
    /// The paragraph's span id.
    span: SharedString,
    range: Range<usize>,
    /// Where it was pressed, in the window.
    at: Point<Pixels>,
    started: Instant,
}

impl Global for LinkGlint {}

/// Starts the glint on `range` of the paragraph `span`, from the press at `at`, replacing any
/// glint still playing.
pub(super) fn start(span: &str, range: Range<usize>, at: Point<Pixels>, cx: &mut App) {
    if cx.reduce_motion() || range.is_empty() {
        return;
    }
    let started = cx.background_executor().now();
    cx.set_global(LinkGlint {
        span: SharedString::from(span.to_owned()),
        range,
        at,
        started,
    });
}

/// The range glinting in paragraph `span`, where it was pressed, and how far through it is (0 to
/// 1), while it plays.
pub(super) fn playing(span: &str, cx: &App) -> Option<(Range<usize>, Point<Pixels>, f32)> {
    let glint = cx.try_global::<LinkGlint>()?;
    if glint.span.as_ref() != span {
        return None;
    }
    let elapsed = cx
        .background_executor()
        .now()
        .saturating_duration_since(glint.started);
    let t = elapsed.as_secs_f32() / DURATION.as_secs_f32();
    (t < 1.).then(|| (glint.range.clone(), glint.at, t))
}

/// The paragraph and range of the last glint started, for tests.
#[cfg(test)]
pub(super) fn last(cx: &App) -> Option<(String, Range<usize>)> {
    cx.try_global::<LinkGlint>()
        .map(|glint| (glint.span.to_string(), glint.range.clone()))
}

/// The link's color at the band's middle: most of the way to white.
fn shine(color: Hsla) -> Hsla {
    Hsla {
        l: color.l + (1. - color.l) * 0.8,
        s: color.s * 0.9,
        ..color
    }
}

/// `color` taken `strength` (0 to 1) of the way to [`shine`], solid. The copy covers the words'
/// own glyphs exactly, so this looks the same as a see-through shine over them.
pub(super) fn lit(color: Hsla, strength: f32) -> Hsla {
    let (from, to) = (Rgba::from(color), Rgba::from(shine(color)));
    let k = strength.clamp(0., 1.);
    let mix = |a: f32, b: f32| a + (b - a) * k;
    Hsla::from(Rgba {
        r: mix(from.r, to.r),
        g: mix(from.g, to.g),
        b: mix(from.b, to.b),
        a: from.a,
    })
}

/// The runs of `runs` over `bytes`, lit by `strength`: no underline, strikethrough or background,
/// which the text painted under them already has.
pub(super) fn lit_runs(runs: &[TextRun], bytes: Range<usize>, strength: f32) -> Vec<TextRun> {
    let mut lit_runs = Vec::new();
    let mut ix = 0;
    for run in runs {
        let (start, end) = (ix.max(bytes.start), (ix + run.len).min(bytes.end));
        ix += run.len;
        if start < end {
            lit_runs.push(TextRun {
                len: end - start,
                color: lit(run.color, strength),
                underline: None,
                strikethrough: None,
                background_color: None,
                ..run.clone()
            });
        }
    }
    lit_runs
}

/// What to paint at `t` (0 to 1) of a glint across a link `width` wide, pressed `at` along it,
/// both measured along the link as it reads (its rows laid end to end): how strongly the whole
/// link lightens, and the lit strips, each a span along the link with how strongly it shines.
/// The band starts on the press and spreads out, a crest going each way and fading a little,
/// until both have left the link's ends.
fn frame(t: f32, width: Pixels, at: Pixels) -> (f32, Vec<(Pixels, Pixels, f32)>) {
    let t = t.clamp(0., 1.);
    let whole = LIFT * (std::f32::consts::PI * t).sin();
    let half = (width * 0.25).max(px(14.)).min(px(32.));
    let at = at.max(Pixels::ZERO).min(width);
    // CSS's ease (0.4, 0, 0.2, 1), near enough: quick out, gentle in.
    let eased = 1. - (1. - t).powf(2.6);
    // The ring's radius, in half-bands: from the press to past the far end.
    let reach = (at.max(width - at) + half) / half;
    let radius = reach * eased;
    let fade = 1. - 0.3 * eased;
    let strip = half * 2. / STRIPS as f32;
    let count = (width / strip).ceil() as usize;
    let strips = (0..count)
        .map(|i| {
            let from = strip * i as f32;
            let to = (from + strip).min(width);
            let off = (((from + to) / 2. - at) / half).abs();
            let off = (off - radius).abs().min(1.);
            let strength = (std::f32::consts::FRAC_PI_2 * off).cos().powi(2) * fade;
            (from, to, strength)
        })
        .filter(|(from, to, strength)| *strength > 0.02 && to > from)
        .collect();
    (whole, strips)
}

/// One row of a link in the window: its left and right edges, top and height.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Row {
    pub(super) left: Pixels,
    pub(super) right: Pixels,
    pub(super) top: Pixels,
    pub(super) height: Pixels,
}

/// How far along a link, its `rows` laid end to end, the point `at` is: on the row it is on, or
/// the nearest.
fn along(rows: &[Row], at: Point<Pixels>) -> Pixels {
    let distance = |row: &Row| {
        if at.y < row.top {
            row.top - at.y
        } else if at.y >= row.top + row.height {
            at.y - (row.top + row.height)
        } else {
            Pixels::ZERO
        }
    };
    let Some(nearest) = (0..rows.len()).min_by(|a, b| {
        distance(&rows[*a])
            .partial_cmp(&distance(&rows[*b]))
            .unwrap_or(std::cmp::Ordering::Equal)
    }) else {
        return Pixels::ZERO;
    };
    let before = rows[..nearest]
        .iter()
        .fold(Pixels::ZERO, |sum, row| sum + (row.right - row.left));
    let row = rows[nearest];
    before
        + (at.x - row.left)
            .max(Pixels::ZERO)
            .min(row.right - row.left)
}

/// The masks to paint the link's text through at `t`, per row: `(row, left, right, strength)`.
fn layers(rows: &[Row], at: Point<Pixels>, t: f32) -> Vec<(usize, Pixels, Pixels, f32)> {
    let width = rows
        .iter()
        .fold(Pixels::ZERO, |sum, row| sum + (row.right - row.left));
    if width <= Pixels::ZERO {
        return Vec::new();
    }
    let (whole, strips) = frame(t, width, along(rows, at));
    let mut layers = Vec::new();
    let mut before = Pixels::ZERO;
    for (index, row) in rows.iter().enumerate() {
        if whole > 0.02 {
            layers.push((index, row.left, row.right, whole));
        }
        for (from, to, strength) in &strips {
            let from = (row.left + *from - before).max(row.left);
            let to = (row.left + *to - before).min(row.right);
            if from < to {
                // Solid, so each strip carries the whole link's lift too.
                layers.push((index, from, to, whole + (1. - whole) * strength));
            }
        }
        before += row.right - row.left;
    }
    layers
}

/// Paints one frame of the glint pressed at `at`, `t` through, over `rows`: `draw(row, strength)`
/// paints that row's text lit by `strength`, inside the mask this sets. Asks for the next frame.
pub(super) fn paint(
    rows: &[Row],
    at: Point<Pixels>,
    t: f32,
    window: &mut Window,
    cx: &mut App,
    mut draw: impl FnMut(usize, f32, &mut Window, &mut App),
) {
    for (index, left, right, strength) in layers(rows, at, t) {
        let row = rows[index];
        let bounds = Bounds::from_corners(point(left, row.top), point(right, row.top + row.height));
        window.with_content_mask(Some(ContentMask { bounds }), |window| {
            draw(index, strength, window, cx);
        });
    }
    // Bounded: `playing` ends the glint after `DURATION`.
    window.request_animation_frame();
}

/// The rows of `range` in `text`, as byte ranges with their left and right edges and top, from
/// `position` (a text layout's `position_for_index`). A row that wraps starts at `origin_x`.
///
/// GPUI counts a line's end index as part of that line, so a character that opens a wrapped row
/// starts where the row before ends. It goes on the row it ends on; a space that ends a row has
/// no width there and is left out, so the row's text starts on its first word.
pub(super) fn text_rows(
    text: &str,
    range: Range<usize>,
    origin_x: Pixels,
    position: impl Fn(usize) -> Option<Point<Pixels>>,
) -> Vec<(Range<usize>, Pixels, Pixels, Pixels)> {
    let mut rows: Vec<(Range<usize>, Pixels, Pixels, Pixels)> = Vec::new();
    let Some(slice) = text.get(range.clone()) else {
        return rows;
    };
    for (offset, ch) in slice.char_indices() {
        if ch == '\n' {
            continue;
        }
        let start = range.start + offset;
        let end = start + ch.len_utf8();
        let (Some(from), Some(to)) = (position(start), position(end)) else {
            continue;
        };
        match rows.last_mut() {
            Some((bytes, _, right, top)) if *top == to.y => {
                bytes.end = end;
                *right = to.x;
            }
            _ if from.y == to.y => rows.push((start..end, from.x, to.x, to.y)),
            _ if to.x <= origin_x => {}
            _ => rows.push((start..end, origin_x, to.x, to.y)),
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brightest(strips: &[(Pixels, Pixels, f32)]) -> (Pixels, Pixels, f32) {
        *strips
            .iter()
            .max_by(|a, b| a.2.total_cmp(&b.2))
            .expect("a lit strip")
    }

    #[test]
    fn the_ripple_starts_on_the_press_and_spreads_both_ways() {
        let (width, at) = (px(200.), px(60.));
        let (start, strips) = frame(0., width, at);
        assert_eq!(start, 0., "no lift before it starts");
        let first = brightest(&strips);
        assert!(
            first.0 <= at && first.1 >= at && first.2 > 0.9,
            "lit where pressed: {strips:?}"
        );

        let (_, strips) = frame(0.15, width, at);
        let left: Vec<_> = strips.iter().copied().filter(|s| s.1 <= at).collect();
        let right: Vec<_> = strips.iter().copied().filter(|s| s.0 >= at).collect();
        assert!(
            brightest(&left).2 > 0.6 && brightest(&right).2 > 0.6,
            "a crest each way: {strips:?}"
        );
        let middle = strips
            .iter()
            .find(|s| s.0 <= at && s.1 >= at)
            .map_or(0., |s| s.2);
        assert!(middle < 0.3, "the press point has dimmed again: {strips:?}");

        let (half, _) = frame(0.5, width, at);
        assert!((half - LIFT).abs() < 1e-4, "the most lift halfway: {half}");

        let (end, strips) = frame(1., width, at);
        assert!(end.abs() < 1e-4, "the lift is gone at the end: {end}");
        assert!(
            strips.is_empty(),
            "both crests have left the ends: {strips:?}"
        );
    }

    #[test]
    fn the_band_is_soft_at_its_edges() {
        let (_, strips) = frame(0.5, px(400.), px(0.));
        let first = strips.first().map(|s| s.2).unwrap_or_default();
        let last = strips.last().map(|s| s.2).unwrap_or_default();
        let most = strips.iter().map(|s| s.2).fold(0., f32::max);
        assert!(first < most * 0.5 && last < most * 0.5, "{strips:?}");
    }

    #[test]
    fn along_lays_the_rows_end_to_end() {
        let rows = [
            Row {
                left: px(110.),
                right: px(190.),
                top: px(20.),
                height: px(16.),
            },
            Row {
                left: px(10.),
                right: px(60.),
                top: px(36.),
                height: px(16.),
            },
        ];
        let along = |x: f32, y: f32| along(&rows, point(px(x), px(y)));
        assert_eq!(along(130., 25.), px(20.), "on the first row");
        assert_eq!(
            along(40., 40.),
            px(110.),
            "on the second row, after the first"
        );
        assert_eq!(along(500., 40.), px(130.), "past the end keeps to it");
        assert_eq!(along(130., -50.), px(20.), "above it takes the nearest row");
        assert_eq!(super::along(&[], point(px(1.), px(1.))), Pixels::ZERO);
    }

    #[test]
    fn layers_stay_inside_their_rows() {
        let rows = [
            Row {
                left: px(100.),
                right: px(180.),
                top: px(0.),
                height: px(20.),
            },
            Row {
                left: px(0.),
                right: px(40.),
                top: px(20.),
                height: px(20.),
            },
        ];
        for t in [0., 0.2, 0.5, 0.8] {
            let layers = layers(&rows, point(px(120.), px(5.)), t);
            assert!(!layers.is_empty(), "something lit at {t}");
            for (index, left, right, strength) in layers {
                let row = rows[index];
                assert!(left >= row.left && right <= row.right && left < right);
                assert!((0. ..=1.).contains(&strength));
            }
        }
        assert!(layers(&rows, point(px(120.), px(5.)), 1.).is_empty());
        let flat = [Row {
            left: px(5.),
            right: px(5.),
            top: px(0.),
            height: px(20.),
        }];
        assert!(layers(&flat, point(px(5.), px(5.)), 0.5).is_empty());
    }

    #[test]
    fn shine_lightens_towards_white_and_keeps_the_hue() {
        let blue = gpui_kit::hsla(0.59, 1., 0.63, 1.);
        let light = shine(blue);
        assert!(light.l > 0.9 && light.l < 1.);
        assert_eq!(light.h, blue.h);
        assert_eq!(light.a, 1.);
    }

    #[test]
    fn lit_mixes_solid_from_the_link_to_the_shine() {
        let blue = gpui_kit::hsla(0.59, 1., 0.63, 1.);
        let none = Rgba::from(lit(blue, 0.));
        let full = Rgba::from(lit(blue, 1.));
        let half = Rgba::from(lit(blue, 0.5));
        let (b, s) = (Rgba::from(blue), Rgba::from(shine(blue)));
        assert!((none.r - b.r).abs() < 0.01 && (full.r - s.r).abs() < 0.01);
        assert!(half.r > b.r && half.r < s.r);
        assert_eq!(half.a, 1.);
        assert_eq!(
            lit(Hsla::default(), 1.).a,
            0.,
            "an invisible run stays invisible"
        );
    }

    #[test]
    fn lit_runs_cover_only_the_row() {
        let run = |len: usize, color: Hsla| TextRun {
            len,
            font: gpui_kit::font(".SystemUIFont"),
            color,
            background_color: Some(color),
            underline: None,
            strikethrough: None,
        };
        let blue = gpui_kit::hsla(0.59, 1., 0.63, 1.);
        let grey = gpui_kit::hsla(0., 0., 0.5, 1.);
        let runs = [run(4, grey), run(6, blue), run(3, grey)];
        let lit = lit_runs(&runs, 6..12, 1.);
        assert_eq!(
            lit.iter().map(|run| run.len).collect::<Vec<_>>(),
            vec![4, 2]
        );
        assert_eq!(lit[0].color, super::lit(blue, 1.));
        assert!(lit.iter().all(|run| run.background_color.is_none()));
        assert!(lit_runs(&runs, 20..30, 1.).is_empty());
    }

    #[test]
    fn text_rows_split_a_wrapped_link_and_drop_the_wrapping_space() {
        // "ab cd": "ab " on the first row from x 50, "cd" wrapped to the next from x 0. Each
        // character is 10 wide; the space's end is the wrapped row's start.
        let text = "ab cd";
        let position = |index: usize| {
            Some(match index {
                0..=2 => point(px(50. + 10. * index as f32), px(0.)),
                _ => point(px(10. * (index - 3) as f32), px(20.)),
            })
        };
        let rows = text_rows(text, 0..5, px(0.), position);
        assert_eq!(
            rows,
            vec![
                (0..2, px(50.), px(70.), px(0.)),
                (3..5, px(0.), px(20.), px(20.)),
            ]
        );
        assert!(text_rows(text, 4..9, px(0.), position).is_empty());
    }

    #[test]
    fn a_wrapped_word_keeps_its_first_character() {
        // "abcd" broken mid-word: "ab" ends the first row at x 20; "c" opens the next row.
        let position = |index: usize| {
            Some(match index {
                0..=2 => point(px(10. * index as f32), px(0.)),
                _ => point(px(10. * (index - 2) as f32), px(20.)),
            })
        };
        let rows = text_rows("abcd", 0..4, px(0.), position);
        assert_eq!(
            rows,
            vec![
                (0..2, px(0.), px(20.), px(0.)),
                (2..4, px(0.), px(20.), px(20.)),
            ]
        );
    }
}
