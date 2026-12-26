//! Chat attachment sizes on the wire and in stored message JSON. Upload claims
//! are a separate contract and always carry the actual byte count.
use serde::{Deserialize, Deserializer, Serialize};

pub(crate) const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
pub(crate) const MAX_DIRECT_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub(crate) const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const MAX_TOTAL_IMAGE_BYTES: u64 = 80 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(try_from = "WireAttachment", into = "WireAttachment")]
pub struct Attachment {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub mime_type: String,
    /// Actual bytes, including for files encoded for older clients.
    pub size_bytes: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireAttachment {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    name: String,
    mime_type: String,
    size_bytes: u64,
    #[serde(
        default,
        deserialize_with = "present_size",
        skip_serializing_if = "Option::is_none"
    )]
    full_size_bytes: Option<u64>,
}

// Optional key, not a nullable size.
fn present_size<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    u64::deserialize(d).map(Some)
}

impl From<Attachment> for WireAttachment {
    fn from(a: Attachment) -> Self {
        // Older readers reject an entire thread if even one sizeBytes exceeds 50 MiB.
        let large = a.kind == "file" && a.size_bytes > MAX_FILE_BYTES;
        Self {
            kind: a.kind,
            id: a.id,
            name: a.name,
            mime_type: a.mime_type,
            size_bytes: if large { MAX_FILE_BYTES } else { a.size_bytes },
            full_size_bytes: large.then_some(a.size_bytes),
        }
    }
}

impl TryFrom<WireAttachment> for Attachment {
    type Error = &'static str;

    fn try_from(a: WireAttachment) -> Result<Self, Self::Error> {
        let size_bytes = match a.full_size_bytes {
            None => a.size_bytes,
            Some(full)
                if a.kind == "file" && a.size_bytes == MAX_FILE_BYTES && full > MAX_FILE_BYTES =>
            {
                full
            }
            Some(_) => return Err("Invalid full attachment size."),
        };
        let file = Self {
            kind: a.kind,
            id: a.id.trim().into(),
            name: a.name.trim().into(),
            mime_type: a.mime_type.trim().into(),
            size_bytes,
        };
        file.validate()?;
        Ok(file)
    }
}

impl Attachment {
    pub(super) fn validate(&self) -> Result<(), &'static str> {
        let valid_size = match self.kind.as_str() {
            "file" => (1..=MAX_DIRECT_FILE_BYTES).contains(&self.size_bytes),
            "image" => {
                self.size_bytes <= MAX_IMAGE_BYTES
                    && self.mime_type.to_ascii_lowercase().starts_with("image/")
            }
            _ => !self.kind.trim().is_empty() && self.kind.encode_utf16().count() <= 50,
        };
        if !valid_size
            || self.id.is_empty()
            || self.id.len() > 128
            || !self
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || self.name.is_empty()
            || self.name.encode_utf16().count() > 255
            || self.mime_type.is_empty()
            || self.mime_type.encode_utf16().count() > 100
        {
            return Err("Invalid attachment.");
        }
        Ok(())
    }

    pub(crate) fn counts_as_image(&self) -> bool {
        self.kind == "image"
            || ["image/gif", "image/jpeg", "image/png", "image/webp"]
                .contains(&self.mime_type.to_ascii_lowercase().as_str())
    }
}
