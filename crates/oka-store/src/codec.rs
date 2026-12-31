use serde::{de::DeserializeOwned, Serialize};

use crate::error::StoreError;

/// Bit 0 of envelope byte 1 indicates zstd level-1 compression.
pub const FLAG_ZSTD: u8 = 0x01;
/// Compress payloads at or above this threshold (in bytes).
pub const ZSTD_THRESHOLD_BYTES: usize = 512;
pub const ZSTD_LEVEL: i32 = 1;
pub const ENVELOPE_HEADER_LEN: usize = 2;

/// Encodes a value into `[version: u8][flags: u8][payload...]`.
///
/// Uses `postcard` for compact binary encoding and applies zstd level-1
/// compression when the serialized payload is at least 512 bytes.
pub fn encode_envelope<T: Serialize>(version: u8, value: &T) -> Result<Vec<u8>, StoreError> {
    let raw = postcard::to_stdvec(value).map_err(|e| StoreError::Encode(e.to_string()))?;
    if raw.len() >= ZSTD_THRESHOLD_BYTES {
        let compressed =
            zstd::bulk::compress(&raw, ZSTD_LEVEL).map_err(|e| StoreError::Encode(e.to_string()))?;
        if compressed.len() < raw.len() {
            let mut out = Vec::with_capacity(ENVELOPE_HEADER_LEN + compressed.len());
            out.push(version);
            out.push(FLAG_ZSTD);
            out.extend_from_slice(&compressed);
            return Ok(out);
        }
    }
    let mut out = Vec::with_capacity(ENVELOPE_HEADER_LEN + raw.len());
    out.push(version);
    out.push(0);
    out.extend_from_slice(&raw);
    Ok(out)
}

/// Encodes raw bytes directly into an envelope without postcard framing.
pub fn encode_raw_envelope(version: u8, raw: &[u8]) -> Result<Vec<u8>, StoreError> {
    if raw.len() >= ZSTD_THRESHOLD_BYTES {
        let compressed =
            zstd::bulk::compress(raw, ZSTD_LEVEL).map_err(|e| StoreError::Encode(e.to_string()))?;
        if compressed.len() < raw.len() {
            let mut out = Vec::with_capacity(ENVELOPE_HEADER_LEN + compressed.len());
            out.push(version);
            out.push(FLAG_ZSTD);
            out.extend_from_slice(&compressed);
            return Ok(out);
        }
    }
    let mut out = Vec::with_capacity(ENVELOPE_HEADER_LEN + raw.len());
    out.push(version);
    out.push(0);
    out.extend_from_slice(raw);
    Ok(out)
}

/// Decodes `[version: u8][flags: u8][payload...]`, returning `(version, value)`.
pub fn decode_envelope<T: DeserializeOwned>(raw: &[u8]) -> Result<(u8, T), StoreError> {
    if raw.len() < ENVELOPE_HEADER_LEN {
        return Err(StoreError::CorruptEnvelope("envelope shorter than 2 bytes"));
    }
    let version = raw[0];
    let flags = raw[1];
    if (flags & !FLAG_ZSTD) != 0 {
        return Err(StoreError::CorruptEnvelope("unknown envelope flags"));
    }
    let body = &raw[ENVELOPE_HEADER_LEN..];
    let decoded = if (flags & FLAG_ZSTD) != 0 {
        let decompressed =
            zstd::stream::decode_all(body).map_err(|e| StoreError::Decode(e.to_string()))?;
        postcard::from_bytes::<T>(&decompressed).map_err(|e| StoreError::Decode(e.to_string()))?
    } else {
        postcard::from_bytes::<T>(body).map_err(|e| StoreError::Decode(e.to_string()))?
    };
    Ok((version, decoded))
}

/// Decodes raw envelope bytes returning `(version, payload_bytes)`.
pub fn decode_raw_envelope(raw: &[u8]) -> Result<(u8, Vec<u8>), StoreError> {
    if raw.len() < ENVELOPE_HEADER_LEN {
        return Err(StoreError::CorruptEnvelope("envelope shorter than 2 bytes"));
    }
    let version = raw[0];
    let flags = raw[1];
    if (flags & !FLAG_ZSTD) != 0 {
        return Err(StoreError::CorruptEnvelope("unknown envelope flags"));
    }
    let body = &raw[ENVELOPE_HEADER_LEN..];
    if (flags & FLAG_ZSTD) != 0 {
        let decompressed =
            zstd::stream::decode_all(body).map_err(|e| StoreError::Decode(e.to_string()))?;
        Ok((version, decompressed))
    } else {
        Ok((version, body.to_vec()))
    }
}
