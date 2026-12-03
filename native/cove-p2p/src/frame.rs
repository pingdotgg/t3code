use serde::{Serialize, de::DeserializeOwned};
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub(super) const CHUNK_SIZE: usize = 64 * 1024;
pub(super) const MAX_FRAME_LEN: usize = 16 * 1024 * 1024 + 1;
pub(super) const MAX_WEBSOCKET_PAYLOAD: usize = 16 * 1024 * 1024;

pub(super) const FRAME_OPEN: u8 = 0;
pub(super) const FRAME_DATA: u8 = 1;
pub(super) const FRAME_TEXT: u8 = 2;
pub(super) const FRAME_END: u8 = 3;
pub(super) const FRAME_CLOSE: u8 = 4;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Frame {
    pub kind: u8,
    pub data: Vec<u8>,
}

async fn read_varint<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<usize>> {
    let mut buf = [0u8; 10];
    for i in 0..buf.len() {
        let mut byte = [0u8; 1];
        let n = reader.read(&mut byte).await?;
        if n == 0 {
            if i == 0 {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated varint length prefix",
            ));
        }
        buf[i] = byte[0];
        match unsigned_varint::decode::usize(&buf[..=i]) {
            Ok((len, _)) => return Ok(Some(len)),
            Err(unsigned_varint::decode::Error::Insufficient) => continue,
            Err(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid varint length prefix",
                ));
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "varint length prefix too large",
    ))
}

pub(super) async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Frame> {
    let Some(len) = read_varint(reader).await? else {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "tunnel stream closed",
        ));
    };
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Empty tunnel frame",
        ));
    }
    if len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Tunnel frame exceeded maximum size",
        ));
    }
    let kind = reader.read_u8().await?;
    let mut data = vec![0u8; len - 1];
    if !data.is_empty() {
        reader.read_exact(&mut data).await?;
    }
    Ok(Frame { kind, data })
}

pub(super) async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    kind: u8,
    data: &[u8],
) -> io::Result<()> {
    let total = data
        .len()
        .checked_add(1)
        .filter(|len| *len <= MAX_FRAME_LEN)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Tunnel frame exceeded maximum size",
            )
        })?;
    let mut prefix_buf = unsigned_varint::encode::usize_buffer();
    let prefix = unsigned_varint::encode::usize(total, &mut prefix_buf);
    writer.write_all(prefix).await?;
    writer.write_all(&[kind]).await?;
    if !data.is_empty() {
        writer.write_all(data).await?;
    }
    writer.flush().await
}

pub(super) async fn write_json<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
) -> io::Result<()> {
    let bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    if bytes.len() > CHUNK_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Tunnel headers exceeded maximum size",
        ));
    }
    write_frame(writer, FRAME_OPEN, &bytes).await
}

pub(super) async fn read_json<R: AsyncRead + Unpin, T: DeserializeOwned>(
    reader: &mut R,
) -> io::Result<T> {
    let frame = read_frame(reader).await?;
    if frame.kind != FRAME_OPEN || frame.data.len() > CHUNK_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid tunnel headers",
        ));
    }
    serde_json::from_slice(&frame.data)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))
}

pub(super) fn encode_close_payload(code: u16, reason: &str) -> Vec<u8> {
    let mut end = reason.len().min(123);
    while end > 0 && !reason.is_char_boundary(end) {
        end -= 1;
    }
    let slice = &reason.as_bytes()[..end];
    let mut bytes = Vec::with_capacity(2 + slice.len());
    bytes.extend_from_slice(&code.to_be_bytes());
    bytes.extend_from_slice(slice);
    bytes
}

pub(super) fn decode_close_payload(data: &[u8]) -> io::Result<(u16, String)> {
    if data.len() < 2 || data.len() > 125 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid WebSocket close frame",
        ));
    }
    let code = u16::from_be_bytes([data[0], data[1]]);
    let reason = std::str::from_utf8(&data[2..])
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?
        .to_string();
    Ok((code, reason))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn round_trips_frames_and_close_payloads() {
        let (mut writer, mut reader) = tokio::io::duplex(256 * 1024);
        write_json(&mut writer, &serde_json::json!({ "method": "GET", "path": "/healthz" }))
            .await
            .unwrap();
        write_frame(&mut writer, FRAME_DATA, b"hello").await.unwrap();
        write_frame(&mut writer, FRAME_END, &[]).await.unwrap();
        let close = encode_close_payload(4001, "expired-你好世界");
        write_frame(&mut writer, FRAME_CLOSE, &close).await.unwrap();

        let head: serde_json::Value = read_json(&mut reader).await.unwrap();
        assert_eq!(head["path"], "/healthz");
        assert_eq!(
            read_frame(&mut reader).await.unwrap(),
            Frame {
                kind: FRAME_DATA,
                data: b"hello".to_vec()
            }
        );
        assert_eq!(
            read_frame(&mut reader).await.unwrap(),
            Frame {
                kind: FRAME_END,
                data: Vec::new()
            }
        );
        let close_frame = read_frame(&mut reader).await.unwrap();
        assert_eq!(close_frame.kind, FRAME_CLOSE);
        assert_eq!(
            decode_close_payload(&close_frame.data).unwrap(),
            (4001, "expired-你好世界".to_string())
        );
    }
}
