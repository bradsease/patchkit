// Zero-DOM streaming XML scanner with strict well-formedness checking.
// Scans UTF-8 bytes directly in a single pass with zero heap allocation per tag/attribute.

use std::borrow::Cow;

#[inline]
pub fn local_name(tag: &[u8]) -> &[u8] {
    let mut i = 0;
    while i < tag.len() {
        if tag[i] == b':' {
            return &tag[i + 1..];
        }
        i += 1;
    }
    tag
}

#[inline]
fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

#[inline]
fn is_tag_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_tag_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'-')
}

#[inline]
fn has_non_ws(bytes: &[u8]) -> bool {
    bytes.iter().any(|&b| !is_ws(b))
}

#[inline]
fn find_byte(haystack: &[u8], needle: u8) -> Option<usize> {
    haystack.iter().position(|&b| b == needle)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    let first = needle[0];
    let nlen = needle.len();
    if haystack.len() < nlen {
        return None;
    }
    let mut i = 0;
    let limit = haystack.len() - nlen;
    while i <= limit {
        let rel = find_byte(&haystack[i..=limit], first)?;
        let pos = i + rel;
        if &haystack[pos..pos + nlen] == needle {
            return Some(pos);
        }
        i = pos + 1;
    }
    None
}

/// Unescape XML character entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&#123;`, `&#x1F;`).
/// Zero-copy fast path when `&` is absent.
pub fn unescape_xml_bytes<'a>(raw: &'a [u8]) -> Cow<'a, [u8]> {
    if find_byte(raw, b'&').is_none() {
        return Cow::Borrowed(raw);
    }
    let mut out = Vec::with_capacity(raw.len());
    append_unescaped_xml(raw, &mut out);
    Cow::Owned(out)
}

pub fn append_unescaped_xml(raw: &[u8], out: &mut Vec<u8>) {
    let mut i = 0;
    while i < raw.len() {
        if let Some(rel) = find_byte(&raw[i..], b'&') {
            if rel > 0 {
                out.extend_from_slice(&raw[i..i + rel]);
            }
            let amp = i + rel;
            if let Some(semi_rel) = find_byte(&raw[amp + 1..], b';') {
                let entity = &raw[amp + 1..amp + 1 + semi_rel];
                let decoded = match entity {
                    b"amp" => {
                        out.push(b'&');
                        true
                    }
                    b"lt" => {
                        out.push(b'<');
                        true
                    }
                    b"gt" => {
                        out.push(b'>');
                        true
                    }
                    b"quot" => {
                        out.push(b'"');
                        true
                    }
                    b"apos" => {
                        out.push(b'\'');
                        true
                    }
                    _ if entity.starts_with(b"#x") || entity.starts_with(b"#X") => {
                        if let Ok(hex) = core::str::from_utf8(&entity[2..]) {
                            if let Ok(cp) = u32::from_str_radix(hex, 16) {
                                if let Some(ch) = char::from_u32(cp) {
                                    let mut buf = [0u8; 4];
                                    out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    }
                    _ if entity.starts_with(b"#") => {
                        if let Ok(dec) = core::str::from_utf8(&entity[1..]) {
                            if let Ok(cp) = dec.parse::<u32>() {
                                if let Some(ch) = char::from_u32(cp) {
                                    let mut buf = [0u8; 4];
                                    out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    }
                    _ => false,
                };
                if decoded {
                    i = amp + 1 + semi_rel + 1;
                    continue;
                }
            }
            out.push(b'&');
            i = amp + 1;
        } else {
            out.extend_from_slice(&raw[i..]);
            break;
        }
    }
}

/// Zero-copy attribute slice parsed and already syntax-validated by `scan_xml`.
#[derive(Clone, Copy)]
pub struct AttrSlice<'a>(pub &'a [u8]);

impl<'a> AttrSlice<'a> {
    /// Find attribute value by exact name (zero allocation for unescaped values).
    #[inline]
    pub fn get(&self, target: &[u8]) -> Option<Cow<'a, [u8]>> {
        let bytes = self.0;
        let len = bytes.len();
        let mut pos = 0;
        while pos < len {
            while pos < len && is_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len {
                break;
            }
            let name_start = pos;
            while pos < len && !is_ws(bytes[pos]) && bytes[pos] != b'=' {
                pos += 1;
            }
            let name = &bytes[name_start..pos];
            while pos < len && is_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len || bytes[pos] != b'=' {
                break;
            }
            pos += 1;
            while pos < len && is_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len {
                break;
            }
            let quote = bytes[pos];
            pos += 1;
            let val_start = pos;
            let rel = find_byte(&bytes[val_start..], quote)?;
            let val = &bytes[val_start..val_start + rel];
            pos = val_start + rel + 1;
            if name == target {
                return Some(unescape_xml_bytes(val));
            }
        }
        None
    }
}

pub trait XmlHandler<'a> {
    fn on_start(
        &mut self,
        local: &'a [u8],
        attrs: AttrSlice<'a>,
        depth: usize,
        self_closing: bool,
    ) -> Result<(), String>;
    fn on_text(&mut self, raw: &'a [u8], is_cdata: bool);
    fn on_end(&mut self, local: &'a [u8], depth: usize);
}

/// Stream-parse an XML UTF-8 byte slice, invoking `handler` for every start tag, text chunk, and end tag.
/// Enforces full XML well-formedness (matching tags, quotes, comments, CDATA, PI, DOCTYPE, single root).
pub fn scan_xml<'a, H: XmlHandler<'a>>(input: &'a [u8], handler: &mut H) -> Result<(), String> {
    // Strip optional UTF-8 BOM
    let bytes = if input.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &input[3..]
    } else {
        input
    };

    if !has_non_ws(bytes) {
        return Err("The file is empty.".to_string());
    }

    let len = bytes.len();
    let mut pos = 0usize;
    let mut stack: Vec<&'a [u8]> = Vec::with_capacity(16);
    let mut seen_root = false;

    while pos < len {
        let lt = match find_byte(&bytes[pos..], b'<') {
            Some(rel) => pos + rel,
            None => {
                let rem = &bytes[pos..];
                if !stack.is_empty() {
                    if has_non_ws(rem) {
                        handler.on_text(rem, false);
                    }
                } else if has_non_ws(rem) {
                    return Err("Unexpected trailing text outside XML root element".to_string());
                }
                break;
            }
        };

        if lt > pos {
            let chunk = &bytes[pos..lt];
            if !stack.is_empty() {
                handler.on_text(chunk, false);
            } else if has_non_ws(chunk) {
                return Err("Unexpected text before XML root element".to_string());
            }
        }

        pos = lt;
        let rem = &bytes[pos..];

        // Comment <!-- ... -->
        if rem.starts_with(b"<!--") {
            let end_rel = find_bytes(&rem[4..], b"-->")
                .ok_or_else(|| "Unterminated XML comment".to_string())?;
            pos += 4 + end_rel + 3;
            continue;
        }

        // CDATA <![CDATA[ ... ]]>
        if rem.starts_with(b"<![CDATA[") {
            let end_rel = find_bytes(&rem[9..], b"]]>")
                .ok_or_else(|| "Unterminated CDATA section".to_string())?;
            if !stack.is_empty() {
                handler.on_text(&rem[9..9 + end_rel], true);
            }
            pos += 9 + end_rel + 3;
            continue;
        }

        // Processing instruction <? ... ?>
        if rem.starts_with(b"<?") {
            let end_rel = find_bytes(&rem[2..], b"?>")
                .ok_or_else(|| "Unterminated XML declaration".to_string())?;
            pos += 2 + end_rel + 2;
            continue;
        }

        // DOCTYPE
        if rem.len() >= 9 && rem[..9].eq_ignore_ascii_case(b"<!DOCTYPE") {
            let end_rel =
                find_byte(&rem[9..], b'>').ok_or_else(|| "Unterminated DOCTYPE".to_string())?;
            pos += 9 + end_rel + 1;
            continue;
        }

        // Closing tag </name>
        if rem.starts_with(b"</") {
            let end_rel = find_byte(&rem[2..], b'>')
                .ok_or_else(|| "Unterminated closing XML tag".to_string())?;
            let close_raw = &rem[2..2 + end_rel];
            let mut cs = 0;
            let mut ce = close_raw.len();
            while cs < ce && is_ws(close_raw[cs]) {
                cs += 1;
            }
            while ce > cs && is_ws(close_raw[ce - 1]) {
                ce -= 1;
            }
            let close_name = &close_raw[cs..ce];
            let top = stack.pop();
            if top != Some(close_name) {
                let name_str = String::from_utf8_lossy(close_name);
                return Err(format!("Mismatched closing tag </{name_str}>"));
            }
            let depth = stack.len();
            handler.on_end(local_name(close_name), depth);
            pos += 2 + end_rel + 1;
            continue;
        }

        // Opening tag <name attrs... > or <name attrs... />
        pos += 1; // skip '<'
        let name_start = pos;
        while pos < len && !is_ws(bytes[pos]) && bytes[pos] != b'/' && bytes[pos] != b'>' {
            pos += 1;
        }
        let tag_name = &bytes[name_start..pos];
        if tag_name.is_empty()
            || !is_tag_start(tag_name[0])
            || !tag_name[1..].iter().all(|&b| is_tag_char(b))
        {
            return Err("Malformed XML tag name".to_string());
        }

        let attr_start = pos;
        let attr_end;
        let mut self_closing = false;

        // Fast path: tag immediately closes with '>' or '/>' (most tags like <ele>, <time>, <trkpt> children!)
        if pos < len && bytes[pos] == b'>' {
            attr_end = pos;
            pos += 1;
        } else if pos + 1 < len && bytes[pos] == b'/' && bytes[pos + 1] == b'>' {
            attr_end = pos;
            self_closing = true;
            pos += 2;
        } else {
            // Scan and validate attributes
            loop {
                while pos < len && is_ws(bytes[pos]) {
                    pos += 1;
                }
                if pos >= len {
                    let t = String::from_utf8_lossy(tag_name);
                    return Err(format!("Unterminated tag <{t}>"));
                }
                if bytes[pos] == b'>' {
                    attr_end = pos;
                    pos += 1;
                    break;
                }
                if bytes[pos] == b'/' && pos + 1 < len && bytes[pos + 1] == b'>' {
                    attr_end = pos;
                    self_closing = true;
                    pos += 2;
                    break;
                }

                let a_start = pos;
                while pos < len
                    && !is_ws(bytes[pos])
                    && bytes[pos] != b'='
                    && bytes[pos] != b'/'
                    && bytes[pos] != b'>'
                {
                    pos += 1;
                }
                let attr_name = &bytes[a_start..pos];
                while pos < len && is_ws(bytes[pos]) {
                    pos += 1;
                }
                if pos >= len || bytes[pos] != b'=' {
                    let a = String::from_utf8_lossy(attr_name);
                    return Err(format!("Expected '=' after attribute {a}"));
                }
                pos += 1;
                while pos < len && is_ws(bytes[pos]) {
                    pos += 1;
                }
                if pos >= len || (bytes[pos] != b'"' && bytes[pos] != b'\'') {
                    let a = String::from_utf8_lossy(attr_name);
                    return Err(format!("Expected quoted value for attribute {a}"));
                }
                let quote = bytes[pos];
                pos += 1;
                let val_rel = find_byte(&bytes[pos..], quote).ok_or_else(|| {
                    let a = String::from_utf8_lossy(attr_name);
                    format!("Unterminated attribute value for {a}")
                })?;
                pos += val_rel + 1;
            }
        }

        let depth = stack.len();
        if depth == 0 {
            if seen_root {
                return Err("Multiple root elements in XML document".to_string());
            }
            seen_root = true;
        }

        let local = local_name(tag_name);
        handler.on_start(
            local,
            AttrSlice(&bytes[attr_start..attr_end]),
            depth,
            self_closing,
        )?;

        if self_closing {
            handler.on_end(local, depth);
        } else {
            stack.push(tag_name);
        }
    }

    if let Some(unclosed) = stack.last() {
        let t = String::from_utf8_lossy(unclosed);
        return Err(format!("Unclosed XML tag <{t}>"));
    }
    if !seen_root {
        return Err("Empty XML document".to_string());
    }
    Ok(())
}
