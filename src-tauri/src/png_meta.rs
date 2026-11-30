use base64::Engine;
use std::collections::HashSet;
use std::fs;
use std::path::Path;

pub const MAX_VALUE_BYTES: usize = 16 * 1024;
const PNG_SIG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

const MOSS_KEYS: &[&str] = &[
    "MOSS_Prompt",
    "MOSS_Negative",
    "MOSS_Mode",
    "MOSS_Steps",
    "MOSS_CFG",
    "MOSS_Seed",
    "MOSS_Resolution",
    "MOSS_Model",
    "MOSS_Created",
];

fn encode_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(12 + data.len());
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(chunk_type);
    hasher.update(data);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
    out
}

fn encode_text_chunk(key: &str, value: &str) -> Result<Vec<u8>, String> {
    if key.is_empty() || key.contains('\0') {
        return Err("Invalid PNG metadata key".to_string());
    }
    if value.len() > MAX_VALUE_BYTES {
        return Err(format!("Metadata value for '{key}' exceeds 16 KiB limit."));
    }
    if value.is_ascii() && !value.contains('\0') {
        let mut data = Vec::with_capacity(key.len() + 1 + value.len());
        data.extend_from_slice(key.as_bytes());
        data.push(0);
        data.extend_from_slice(value.as_bytes());
        Ok(encode_chunk(b"tEXt", &data))
    } else {
        let mut data = Vec::with_capacity(key.len() + 7 + value.len());
        data.extend_from_slice(key.as_bytes());
        data.push(0); // null separator
        data.push(0); // compression flag: uncompressed
        data.push(0); // compression method
        data.push(0); // empty language tag
        data.push(0); // empty translated keyword
        data.extend_from_slice(value.as_bytes());
        Ok(encode_chunk(b"iTXt", &data))
    }
}

fn decode_text_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Option<(String, String)> {
    let nul = data.iter().position(|&b| b == 0)?;
    let key = std::str::from_utf8(&data[..nul]).ok()?.to_string();
    let rest = &data[nul + 1..];

    if chunk_type == b"tEXt" {
        if rest.len() > MAX_VALUE_BYTES {
            return None;
        }
        let val = String::from_utf8_lossy(rest).into_owned();
        return Some((key, val));
    }

    if chunk_type == b"iTXt" {
        if rest.len() < 2 {
            return None;
        }
        let compression_flag = rest[0];
        if compression_flag != 0 {
            return None;
        }
        let after_method = &rest[2..];
        let lang_end = after_method.iter().position(|&b| b == 0)?;
        let after_lang = &after_method[lang_end + 1..];
        let trans_end = after_lang.iter().position(|&b| b == 0)?;
        let text_bytes = &after_lang[trans_end + 1..];
        if text_bytes.len() > MAX_VALUE_BYTES {
            return None;
        }
        let val = std::str::from_utf8(text_bytes).ok()?.to_string();
        return Some((key, val));
    }

    None
}

pub fn read_png_text_chunks(bytes: &[u8]) -> Result<Vec<(String, String)>, String> {
    if bytes.len() < 8 || bytes[..8] != PNG_SIG {
        return Err("Not a valid PNG signature.".to_string());
    }
    let mut pos = 8usize;
    let mut out = Vec::new();
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let ctype: [u8; 4] = bytes[pos + 4..pos + 8].try_into().unwrap();
        let data_start = pos + 8;
        let data_end = data_start.checked_add(len).ok_or("PNG chunk overflow")?;
        let crc_end = data_end.checked_add(4).ok_or("PNG CRC overflow")?;
        if crc_end > bytes.len() {
            return Err("Truncated PNG chunk.".to_string());
        }
        if &ctype == b"tEXt" || &ctype == b"iTXt" {
            if let Some(pair) = decode_text_chunk(&ctype, &bytes[data_start..data_end]) {
                out.push(pair);
            }
        }
        pos = crc_end;
        if &ctype == b"IEND" {
            break;
        }
    }
    Ok(out)
}

pub fn insert_png_text_chunks(bytes: &[u8], entries: &[(String, String)]) -> Result<Vec<u8>, String> {
    if bytes.len() < 8 || bytes[..8] != PNG_SIG {
        return Err("Not a valid PNG signature.".to_string());
    }
    let replace_keys: HashSet<&str> = entries.iter().map(|(k, _)| k.as_str()).collect();
    let mut encoded_new = Vec::new();
    for (k, v) in entries {
        encoded_new.extend_from_slice(&encode_text_chunk(k, v)?);
    }

    let mut out = Vec::with_capacity(bytes.len() + encoded_new.len());
    out.extend_from_slice(&PNG_SIG);

    let mut pos = 8usize;
    let mut inserted = false;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let ctype: [u8; 4] = bytes[pos + 4..pos + 8].try_into().unwrap();
        let data_start = pos + 8;
        let data_end = data_start.checked_add(len).ok_or("PNG chunk overflow")?;
        let crc_end = data_end.checked_add(4).ok_or("PNG CRC overflow")?;
        if crc_end > bytes.len() {
            return Err("Truncated PNG chunk.".to_string());
        }

        if &ctype == b"tEXt" || &ctype == b"iTXt" {
            if let Some((k, _)) = decode_text_chunk(&ctype, &bytes[data_start..data_end]) {
                if replace_keys.contains(k.as_str()) {
                    pos = crc_end;
                    continue;
                }
            }
        }

        if &ctype == b"IEND" && !inserted {
            out.extend_from_slice(&encoded_new);
            inserted = true;
        }

        out.extend_from_slice(&bytes[pos..crc_end]);
        pos = crc_end;
        if &ctype == b"IEND" {
            break;
        }
    }

    if !inserted {
        return Err("PNG missing IEND chunk.".to_string());
    }
    Ok(out)
}

pub fn parse_moss_sidecar(text: &str) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut key_idx = 0usize;
    let mut current_key: Option<&str> = None;
    let mut current_val = String::new();

    for line in text.split_inclusive('\n') {
        let stripped = line.strip_suffix('\n').unwrap_or(line);
        let stripped = stripped.strip_suffix('\r').unwrap_or(stripped);
        let mut matched_idx = None;
        for idx in key_idx..MOSS_KEYS.len() {
            let prefix = format!("{}: ", MOSS_KEYS[idx]);
            if let Some(rest) = stripped.strip_prefix(&prefix) {
                matched_idx = Some((idx, rest));
                break;
            }
        }
        if let Some((idx, val_start)) = matched_idx {
            if let Some(prev_key) = current_key.take() {
                pairs.push((prev_key.to_string(), current_val.clone()));
                current_val.clear();
            }
            current_key = Some(MOSS_KEYS[idx]);
            current_val.push_str(val_start);
            key_idx = idx + 1;
        } else if current_key.is_some() {
            current_val.push('\n');
            current_val.push_str(stripped);
        }
    }

    if let Some(prev_key) = current_key.take() {
        pairs.push((prev_key.to_string(), current_val));
    }

    pairs
}

#[tauri::command]
pub fn embed_png_metadata(png_base64: String, entries: Vec<(String, String)>) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.trim())
        .map_err(|e| format!("Invalid PNG base64: {e}"))?;
    let updated = insert_png_text_chunks(&bytes, &entries)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(updated))
}

#[tauri::command]
pub fn read_png_metadata_base64(png_base64: String) -> Result<Vec<(String, String)>, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.trim())
        .map_err(|e| format!("Invalid PNG base64: {e}"))?;
    read_png_text_chunks(&bytes)
}

#[tauri::command]
pub fn read_image_metadata_file(path: String) -> Result<Vec<(String, String)>, String> {
    let p = Path::new(path.trim());
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if ext == "png" {
        let bytes = fs::read(p).map_err(|e| format!("Failed to read '{}': {e}", p.display()))?;
        let chunks = read_png_text_chunks(&bytes)?;
        if !chunks.is_empty() {
            return Ok(chunks);
        }
    }

    let sidecar = p.with_extension("txt");
    if sidecar.exists() {
        let text = fs::read_to_string(&sidecar)
            .map_err(|e| format!("Failed to read sidecar '{}': {e}", sidecar.display()))?;
        let pairs = parse_moss_sidecar(&text);
        if !pairs.is_empty() {
            return Ok(pairs);
        }
    }

    Ok(vec![])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_png() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&PNG_SIG);
        // Minimal 1x1 RGB IHDR
        out.extend_from_slice(&encode_chunk(
            b"IHDR",
            &[0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0],
        ));
        out.extend_from_slice(&encode_chunk(b"IEND", &[]));
        out
    }

    #[test]
    fn roundtrips_ascii_text_and_unicode_itxt() {
        let png = minimal_png();
        let entries = vec![
            ("MOSS_Prompt".to_string(), "lantern 🏮\nTiếng Việt\n日本語".to_string()),
            ("MOSS_Negative".to_string(), "".to_string()),
            ("MOSS_Mode".to_string(), "fast_6step".to_string()),
            ("MOSS_Seed".to_string(), "12345".to_string()),
        ];
        let injected = insert_png_text_chunks(&png, &entries).unwrap();
        let read_back = read_png_text_chunks(&injected).unwrap();
        assert_eq!(read_back, entries);

        // Re-injecting updated seed replaces without duplicating
        let updated = insert_png_text_chunks(
            &injected,
            &[("MOSS_Seed".to_string(), "99999".to_string())],
        )
        .unwrap();
        let read_updated = read_png_text_chunks(&updated).unwrap();
        let seeds: Vec<_> = read_updated.iter().filter(|(k, _)| k == "MOSS_Seed").collect();
        assert_eq!(seeds.len(), 1);
        assert_eq!(seeds[0].1, "99999");
    }

    #[test]
    fn rejects_values_over_16kib() {
        let png = minimal_png();
        let huge = "a".repeat(MAX_VALUE_BYTES + 1);
        let err = insert_png_text_chunks(&png, &[("MOSS_Prompt".to_string(), huge)]).unwrap_err();
        assert!(err.contains("16 KiB"));
    }

    #[test]
    fn parses_multiline_moss_sidecar() {
        let sidecar = "MOSS_Prompt: line one\nline two\nMOSS_Negative: bad\nMOSS_Mode: quality_cfg\nMOSS_Steps: 35\nMOSS_CFG: 3.0\nMOSS_Seed: 42\nMOSS_Resolution: 1024x1024\nMOSS_Model: OpenMOSS-Team/MOSS-Image-SFT\nMOSS_Created: 2026-11-29T20:00:00\n";
        let pairs = parse_moss_sidecar(sidecar);
        assert_eq!(pairs.len(), 9);
        assert_eq!(pairs[0], ("MOSS_Prompt".to_string(), "line one\nline two".to_string()));
        assert_eq!(pairs[7].1, "OpenMOSS-Team/MOSS-Image-SFT");
    }
}
