//! Storage policy for dynamic tool images shared by ingest and migration 133.
use serde_json::Value;

const MAX_IMAGES: usize = 8;
const MAX_IMAGE_BASE64_LENGTH: usize = (10 * 1024 * 1024_usize).div_ceil(3) * 4;

// Use the client's literal path test, not filesystem access or URL decoding.
fn previews_file(path: &str) -> bool {
    let path = path.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if path.contains(['\r', '\n']) || path.encode_utf16().count() > 4096 {
        return false;
    }
    if let Some((scheme, _)) = path.split_once("://") {
        if scheme.len() > 1
            && scheme.as_bytes()[0].is_ascii_alphabetic()
            && scheme
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))
            && !scheme.eq_ignore_ascii_case("file")
        {
            return false;
        }
    }
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "avif"
                | "bmp"
                | "gif"
                | "ico"
                | "heic"
                | "heif"
                | "jfif"
                | "jpeg"
                | "jpg"
                | "png"
                | "svg"
                | "tif"
                | "tiff"
                | "webp"
        )
    })
}

// Asset indexes count supported image blocks, even those without data or over
// the byte cap. Do not renumber later screenshots when discarding a body.
fn served(block: &Value, remaining: &mut usize) -> bool {
    if *remaining == 0 || block["type"] != "image" {
        return false;
    }
    let source = block
        .get("source")
        .filter(|v| v.is_object() || v.is_array());
    let (mime, data) = if let Some(source) = source {
        if source["type"] != "base64" {
            return false;
        }
        (source["media_type"].as_str(), source["data"].as_str())
    } else {
        (block["mimeType"].as_str(), block["data"].as_str())
    };
    if !matches!(
        mime.map(str::to_ascii_lowercase).as_deref(),
        Some("image/png" | "image/jpeg" | "image/gif" | "image/webp")
    ) {
        return false;
    }
    *remaining -= 1;
    data.is_none_or(|s| {
        s.len() <= MAX_IMAGE_BASE64_LENGTH || s.encode_utf16().count() <= MAX_IMAGE_BASE64_LENGTH
    })
}

fn image_mime(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|s| s.get(..6))
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
}

fn base64_size(value: &Value) -> Option<usize> {
    let encoded = value.as_str()?;
    let body = encoded.trim_end_matches('=');
    (encoded.len() >= 64
        && encoded.len() - body.len() <= 2
        && body
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"+/_-".contains(&c)))
    .then_some(body.len() * 3 / 4)
}

fn strip(value: &mut Value, key: &str, depth: usize, remaining: &mut usize) -> bool {
    if depth > 32 {
        return false;
    }
    let mut changed = false;
    if let Some(entries) = value.as_array_mut() {
        let candidates = depth == 0 || (depth == 1 && key == "content");
        for entry in entries {
            if !(candidates && served(entry, remaining)) {
                changed |= strip(entry, "", depth + 1, remaining);
            }
        }
        return changed;
    }
    if depth == 0 && !value.get("content").is_some_and(Value::is_array) && served(value, remaining)
    {
        return false;
    }
    let Some(record) = value.as_object_mut() else {
        return false;
    };
    let kind = record.get("type");
    let image = key == "image"
        || kind.is_some_and(|k| k == "image")
        || (kind.is_none_or(|k| k == "base64" || image_mime(k))
            && ["mimeType", "mime_type", "media_type", "type"]
                .iter()
                .any(|k| record.get(*k).is_some_and(image_mime)));
    let mut removed = None;
    record.retain(|key, entry| {
        if image && matches!(key.as_str(), "data" | "blob" | "base64") {
            if let Some(size) = base64_size(entry) {
                removed = Some(size);
                return false;
            }
        }
        changed |= strip(entry, key, depth + 1, remaining);
        true
    });
    if let Some(size) = removed {
        record.insert("sizeBytes".into(), size.into());
        changed = true;
    }
    changed
}

/// Returns true only when the stored payload needs to be rewritten.
pub(crate) fn strip_unserved_tool_output_image_bytes(item: &mut Value) -> bool {
    if item["type"] != "dynamic_tool" {
        return false;
    }
    let preview = item["viewedImagePath"].as_str().is_some_and(previews_file);
    let mut remaining = if preview { 0 } else { MAX_IMAGES };
    item.get_mut("output")
        .is_some_and(|output| strip(output, "", 0, &mut remaining))
}
