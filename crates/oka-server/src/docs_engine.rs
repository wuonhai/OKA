use std::{
    collections::BTreeMap,
    fmt::Write as _,
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use calamine::{Data, Reader};
use krilla::color::rgb;
use krilla::geom::{PathBuilder, Point};
use krilla::page::PageSettings;
use krilla::paint::{Fill, Stroke};
use krilla::text::{Font as KrillaFont, TextDirection};
use krilla::Document as KrillaDocument;
use oka_protocol::{
    ArtifactKind, ArtifactPreviewMode, DocumentPreviewPayload, SheetPreviewPage,
};
use quick_xml::{events::Event as XmlEvent, Reader as XmlReader, Writer as XmlWriter};
use rust_xlsxwriter::{Format, Formula, Workbook};
use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

pub const MAX_UPLOAD_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_UPLOAD_BODY_BYTES: usize = 52 * 1024 * 1024;
const MAX_PREVIEW_TEXT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonProbeResult {
    pub python_available: bool,
    pub python_path: Option<String>,
    pub available_libs: Vec<String>,
}

static PYTHON_PROBE_CACHE: OnceLock<PythonProbeResult> = OnceLock::new();
static PDF_FONT_CACHE: OnceLock<Option<KrillaFont>> = OnceLock::new();

pub fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn sanitize_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    if base.is_empty()
        || base == "."
        || base == ".."
        || base.chars().any(char::is_control)
    {
        "attachment.bin".to_string()
    } else {
        base.to_string()
    }
}

pub fn safe_download_mime(mime: &str) -> String {
    let cleaned: String = mime.trim().chars().filter(|c| !c.is_control()).collect();
    let lc = cleaned.to_ascii_lowercase();
    let media_type = lc.split(';').next().unwrap_or("").trim();
    if matches!(
        media_type,
        "text/html"
            | "application/xhtml+xml"
            | "image/svg+xml"
            | "text/javascript"
            | "application/javascript"
            | "application/ecmascript"
            | "text/ecmascript"
    ) || media_type.is_empty()
    {
        "application/octet-stream".to_string()
    } else {
        cleaned
    }
}

pub fn content_disposition_attachment(filename: &str) -> String {
    let clean = sanitize_filename(filename);
    let mut ascii = String::with_capacity(clean.len());
    for ch in clean.chars() {
        if ch.is_ascii()
            && !ch.is_ascii_control()
            && !matches!(ch, '"' | '\\' | ';' | '/' | ':')
        {
            ascii.push(ch);
        } else {
            ascii.push('_');
        }
    }
    if ascii.trim_matches('_').is_empty() {
        ascii = "download.bin".to_string();
    }
    let mut utf8 = String::with_capacity(clean.len() * 2);
    for byte in clean.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            utf8.push(char::from(byte));
        } else {
            let _ = write!(utf8, "%{byte:02X}");
        }
    }
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{utf8}")
}

/// Validates that `raw` is a single complete Unicode emoji / grapheme cluster.
/// Preserves multi-codepoint sequences (e.g. `❤️`, `👍🏽`, `👨‍💻`, `1️⃣`, `🇨🇳`) while
/// rejecting empty strings, plain ASCII words/digits, and multiple separate emojis.
pub fn validate_single_emoji(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("emoji must not be empty".into());
    }
    let mut graphemes = trimmed.graphemes(true);
    let Some(cluster) = graphemes.next() else {
        return Err("emoji must not be empty".into());
    };
    if graphemes.next().is_some() {
        return Err("emoji must be a single grapheme cluster".into());
    }
    if !is_emoji_grapheme(cluster) {
        return Err("input is not a valid emoji".into());
    }
    Ok(cluster.to_string())
}

fn is_emoji_grapheme(cluster: &str) -> bool {
    let has_keycap = cluster.contains('\u{20E3}');
    let mut has_base_emoji = false;
    let mut has_regional = false;

    for ch in cluster.chars() {
        let cp = ch as u32;
        if cp == 0x200D || cp == 0xFE0F || cp == 0xFE0E || cp == 0x20E3 {
            continue;
        }
        if (0x1F3FB..=0x1F3FF).contains(&cp) {
            // Skin-tone modifier cannot stand alone without a base emoji.
            continue;
        }
        if (0xE0020..=0xE007F).contains(&cp) && has_base_emoji {
            // Subdivision flag tag sequence (e.g. 🏴󠁧󠁢󠁥󠁮󠁧󠁿).
            continue;
        }
        if (0x1F1E6..=0x1F1FF).contains(&cp) {
            has_regional = true;
            continue;
        }
        if is_emoji_base_cp(cp) {
            has_base_emoji = true;
            continue;
        }
        if has_keycap && (ch.is_ascii_digit() || ch == '#' || ch == '*') {
            has_base_emoji = true;
            continue;
        }
        // Reject lone ASCII letters/digits/punctuation or ordinary words/CJK text.
        return false;
    }

    has_base_emoji || (has_regional && cluster.chars().count() == 2)
}

fn is_emoji_base_cp(cp: u32) -> bool {
    matches!(
        cp,
        0x203C
            | 0x2049
            | 0x2122
            | 0x2139
            | 0x2194..=0x21AA
            | 0x231A..=0x231B
            | 0x2328
            | 0x23CF
            | 0x23E9..=0x23F3
            | 0x23F8..=0x23FA
            | 0x24C2
            | 0x25AA..=0x25AB
            | 0x25B6
            | 0x25C0
            | 0x25FB..=0x25FE
            | 0x2600..=0x27BF
            | 0x2934..=0x2935
            | 0x2B05..=0x2B07
            | 0x2B1B..=0x2B1C
            | 0x2B50
            | 0x2B55
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1F02F
            | 0x1F0A0..=0x1F0FF
            | 0x1F100..=0x1F2FF
            | 0x1F300..=0x1F3FA
            | 0x1F400..=0x1FAFF
    )
}

#[cfg_attr(not(windows), allow(clippy::needless_bool))]
pub fn is_windows_app_exec_alias(path: &Path) -> bool {
    let s = path.to_string_lossy().to_ascii_lowercase();
    if s.contains("microsoft\\windowsapps") || s.contains("microsoft/windowsapps") {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
            if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && meta.len() == 0 {
                return true;
            }
        }
    }
    false
}

pub fn probe_python() -> &'static PythonProbeResult {
    PYTHON_PROBE_CACHE.get_or_init(run_python_probe)
}

fn find_real_python_candidate() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["python.exe", "python3.exe"]
    } else {
        &["python3", "python"]
    };
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() && !is_windows_app_exec_alias(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn run_python_probe() -> PythonProbeResult {
    let Some(python_exe) = find_real_python_candidate() else {
        return PythonProbeResult {
            python_available: false,
            python_path: None,
            available_libs: Vec::new(),
        };
    };
    let probe_script = "import json, importlib.util; libs=['openpyxl','pandas','docx','pypdf','reportlab','matplotlib']; print(json.dumps([l for l in libs if importlib.util.find_spec(l) is not None]))";
    let output = std::process::Command::new(&python_exe)
        .args(["-c", probe_script])
        .output();
    match output {
        Ok(out) if out.status.success() => {
            let libs: Vec<String> =
                serde_json::from_slice(&out.stdout).unwrap_or_default();
            PythonProbeResult {
                python_available: true,
                python_path: Some(python_exe.to_string_lossy().into_owned()),
                available_libs: libs,
            }
        }
        _ => PythonProbeResult {
            python_available: false,
            python_path: None,
            available_libs: Vec::new(),
        },
    }
}

pub fn infer_artifact_metadata(rel_path: &str, bytes: &[u8]) -> (ArtifactKind, String, ArtifactPreviewMode, Option<u32>) {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "xlsx" => (
            ArtifactKind::Sheet,
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into(),
            ArtifactPreviewMode::SheetTable,
            None,
        ),
        "xls" => (
            ArtifactKind::Sheet,
            "application/vnd.ms-excel".into(),
            ArtifactPreviewMode::SheetTable,
            None,
        ),
        "ods" => (
            ArtifactKind::Sheet,
            "application/vnd.oasis.opendocument.spreadsheet".into(),
            ArtifactPreviewMode::SheetTable,
            None,
        ),
        "csv" => (
            ArtifactKind::Sheet,
            "text/csv; charset=utf-8".into(),
            ArtifactPreviewMode::SheetTable,
            None,
        ),
        "tsv" => (
            ArtifactKind::Sheet,
            "text/tab-separated-values; charset=utf-8".into(),
            ArtifactPreviewMode::SheetTable,
            None,
        ),
        "pdf" => {
            let pages = lopdf::Document::load_mem(bytes)
                .ok()
                .map(|d| d.get_pages().len() as u32);
            (
                ArtifactKind::File,
                "application/pdf".into(),
                ArtifactPreviewMode::PdfPages,
                pages,
            )
        }
        "docx" => (
            ArtifactKind::File,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document".into(),
            ArtifactPreviewMode::Markdown,
            None,
        ),
        "md" | "markdown" => (
            ArtifactKind::File,
            "text/markdown; charset=utf-8".into(),
            ArtifactPreviewMode::Markdown,
            None,
        ),
        "html" | "htm" => (
            ArtifactKind::File,
            "text/html; charset=utf-8".into(),
            ArtifactPreviewMode::Html,
            None,
        ),
        "png" => (ArtifactKind::Image, "image/png".into(), ArtifactPreviewMode::Image, None),
        "jpg" | "jpeg" => (ArtifactKind::Image, "image/jpeg".into(), ArtifactPreviewMode::Image, None),
        "gif" => (ArtifactKind::Image, "image/gif".into(), ArtifactPreviewMode::Image, None),
        "webp" => (ArtifactKind::Image, "image/webp".into(), ArtifactPreviewMode::Image, None),
        "mp4" => (ArtifactKind::Video, "video/mp4".into(), ArtifactPreviewMode::Video, None),
        "webm" => (ArtifactKind::Video, "video/webm".into(), ArtifactPreviewMode::Video, None),
        "txt" | "json" | "toml" | "yaml" | "yml" | "xml" | "rs" | "ts" | "tsx" | "js" | "py" | "sql" | "log" => (
            ArtifactKind::File,
            "text/plain; charset=utf-8".into(),
            ArtifactPreviewMode::Text,
            None,
        ),
        _ => {
            if std::str::from_utf8(bytes).is_ok() {
                (
                    ArtifactKind::File,
                    "text/plain; charset=utf-8".into(),
                    ArtifactPreviewMode::Text,
                    None,
                )
            } else {
                (
                    ArtifactKind::File,
                    "application/octet-stream".into(),
                    ArtifactPreviewMode::DownloadOnly,
                    None,
                )
            }
        }
    }
}

fn detect_doc_kind<'a>(name: &str, mime: &str) -> &'a str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime_lc = mime.to_ascii_lowercase();
    match ext.as_str() {
        "xlsx" | "xls" | "ods" => "spreadsheet",
        "csv" => "csv",
        "tsv" => "tsv",
        "docx" => "docx",
        "pdf" => "pdf",
        "md" | "markdown" => "markdown",
        "html" | "htm" => "html",
        "png" | "jpg" | "jpeg" | "gif" | "webp" => "image",
        "mp4" | "webm" | "mov" => "video",
        "txt" | "json" | "toml" | "yaml" | "yml" | "xml" | "rs" | "ts" | "tsx" | "js" | "py"
        | "sql" | "log" => "text",
        _ => {
            if mime_lc.contains("spreadsheet") || mime_lc.contains("excel") {
                "spreadsheet"
            } else if mime_lc.contains("csv") {
                "csv"
            } else if mime_lc.contains("tab-separated") {
                "tsv"
            } else if mime_lc.contains("wordprocessingml") {
                "docx"
            } else if mime_lc == "application/pdf" {
                "pdf"
            } else if mime_lc.starts_with("image/") {
                "image"
            } else if mime_lc.starts_with("video/") {
                "video"
            } else if mime_lc.contains("markdown") {
                "markdown"
            } else if mime_lc.contains("html") {
                "html"
            } else if mime_lc.starts_with("text/") || mime_lc.contains("json") {
                "text"
            } else {
                "unknown"
            }
        }
    }
}

fn format_calamine_cell(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => {
            if f.is_finite() && f.fract() == 0.0 && *f >= (i64::MIN as f64) && *f <= (i64::MAX as f64) {
                format!("{}", *f as i64)
            } else {
                let s = format!("{f:.6}");
                let trimmed = s.trim_end_matches('0').trim_end_matches('.');
                if trimmed == "-0" {
                    "0".to_string()
                } else {
                    trimmed.to_string()
                }
            }
        }
        Data::Bool(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("{e}"),
    }
}

#[allow(clippy::type_complexity)]
fn parse_spreadsheet_sheet(
    bytes: &[u8],
    sheet_index: usize,
    offset: usize,
    limit: usize,
) -> Result<(Vec<String>, usize, Vec<String>, Vec<Vec<String>>, usize, BTreeMap<String, String>, Vec<String>), String> {
    let cursor = Cursor::new(bytes);
    let mut wb = calamine::open_workbook_auto_from_rs(cursor)
        .map_err(|e| format!("failed to parse spreadsheet: {e}"))?;
    let sheet_names = wb.sheet_names();
    if sheet_names.is_empty() {
        return Err("workbook contains no sheets".into());
    }
    let idx = if sheet_index < sheet_names.len() {
        sheet_index
    } else {
        return Err(format!(
            "sheetIndex {sheet_index} out of range (workbook has {} sheet(s))",
            sheet_names.len()
        ));
    };
    let sheet_name = sheet_names[idx].clone();
    let range = wb
        .worksheet_range(&sheet_name)
        .map_err(|e| format!("failed to read worksheet `{sheet_name}`: {e}"))?;

    let formula_range = wb.worksheet_formula(&sheet_name).ok();
    let mut formulas = BTreeMap::new();
    let mut formula_errors = Vec::new();
    let (height, width) = range.get_size();
    if height == 0 || width == 0 {
        return Ok((sheet_names, idx, Vec::new(), Vec::new(), 0, formulas, formula_errors));
    }

    let (start_r, start_c) = range.start().unwrap_or((0, 0));
    let mut raw_grid: Vec<Vec<String>> = Vec::with_capacity(height);
    for r in 0..height {
        let mut row_vals = Vec::with_capacity(width);
        for c in 0..width {
            let abs_r = start_r as usize + r;
            let abs_c = start_c as usize + c;
            let cell = range.get((r, c)).unwrap_or(&Data::Empty);
            if let Data::Error(err) = cell {
                formula_errors.push(format!("{}{}: {err}", col_to_a1(abs_c), abs_r + 1));
            }
            let mut txt = format_calamine_cell(cell);
            if let Some(ref f_range) = formula_range
                && let Some(f_str) = f_range.get_value((abs_r as u32, abs_c as u32))
                    && !f_str.is_empty() {
                        let full_f = if f_str.starts_with('=') {
                            f_str.clone()
                        } else {
                            format!("={f_str}")
                        };
                        let a1 = format!("{}{}", col_to_a1(abs_c), abs_r + 1);
                        formulas.insert(a1, full_f.clone());
                        if txt.is_empty() {
                            txt = full_f;
                        }
                    }
            row_vals.push(txt);
        }
        raw_grid.push(row_vals);
    }

    let headers = raw_grid.first().cloned().unwrap_or_default();
    let data_rows = if raw_grid.len() > 1 {
        &raw_grid[1..]
    } else {
        &[][..]
    };
    let total_rows = data_rows.len();
    let slice_start = offset.min(total_rows);
    let slice_end = slice_start.saturating_add(limit.max(1)).min(total_rows);
    let rows = data_rows[slice_start..slice_end].to_vec();

    Ok((sheet_names, idx, headers, rows, total_rows, formulas, formula_errors))
}

fn col_to_a1(mut col: usize) -> String {
    let mut out = String::new();
    loop {
        let rem = col % 26;
        out.push((b'A' + rem as u8) as char);
        if col < 26 {
            break;
        }
        col = col / 26 - 1;
    }
    out.chars().rev().collect()
}

#[allow(clippy::type_complexity)]
fn parse_csv_or_tsv(bytes: &[u8], delim: char, offset: usize, limit: usize) -> Result<(Vec<String>, Vec<Vec<String>>, usize), String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "CSV/TSV file is not valid UTF-8".to_string())?;
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let mut rows = Vec::new();
    let mut cur_row = Vec::new();
    let mut cur_cell = String::new();
    let mut in_quotes = false;
    let mut chars = clean.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cur_cell.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cur_cell.push(ch);
            }
        } else if ch == '"' && cur_cell.is_empty() {
            in_quotes = true;
        } else if ch == delim {
            cur_row.push(std::mem::take(&mut cur_cell));
        } else if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            cur_row.push(std::mem::take(&mut cur_cell));
            if !(cur_row.len() == 1 && cur_row[0].is_empty()) {
                rows.push(std::mem::take(&mut cur_row));
            } else {
                cur_row.clear();
            }
        } else if ch == '\n' {
            cur_row.push(std::mem::take(&mut cur_cell));
            if !(cur_row.len() == 1 && cur_row[0].is_empty()) {
                rows.push(std::mem::take(&mut cur_row));
            } else {
                cur_row.clear();
            }
        } else {
            cur_cell.push(ch);
        }
    }
    if !cur_cell.is_empty() || !cur_row.is_empty() {
        cur_row.push(cur_cell);
        rows.push(cur_row);
    }
    if rows.is_empty() {
        return Ok((Vec::new(), Vec::new(), 0));
    }
    let headers = rows.remove(0);
    let total_rows = rows.len();
    let start = offset.min(total_rows);
    let end = start.saturating_add(limit.max(1)).min(total_rows);
    let mut page_rows = rows[start..end].to_vec();
    for r in &mut page_rows {
        if r.len() < headers.len() {
            r.resize(headers.len(), String::new());
        }
    }
    Ok((headers, page_rows, total_rows))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxExtracted {
    pub markdown: String,
    pub paragraphs: Vec<String>,
    pub tables: Vec<Vec<Vec<String>>>,
}

pub fn parse_docx_bytes(bytes: &[u8]) -> Result<DocxExtracted, String> {
    let cursor = Cursor::new(bytes);
    let mut archive =
        ZipArchive::new(cursor).map_err(|e| format!("corrupt docx zip archive: {e}"))?;
    let mut doc_file = archive
        .by_name("word/document.xml")
        .map_err(|e| format!("invalid docx (missing word/document.xml): {e}"))?;
    let mut xml_bytes = Vec::new();
    doc_file
        .read_to_end(&mut xml_bytes)
        .map_err(|e| format!("failed to read word/document.xml: {e}"))?;
    let xml_str =
        String::from_utf8(xml_bytes).map_err(|_| "word/document.xml is not valid UTF-8")?;

    let mut reader = XmlReader::from_str(&xml_str);
    reader.config_mut().trim_text(false);

    let mut out_blocks: Vec<String> = Vec::new();
    let mut paragraphs: Vec<String> = Vec::new();
    let mut tables: Vec<Vec<Vec<String>>> = Vec::new();

    let mut in_table = false;
    let mut cur_table: Vec<Vec<String>> = Vec::new();
    let mut in_row = false;
    let mut cur_row: Vec<String> = Vec::new();
    let mut in_cell = false;
    let mut cur_cell_text = String::new();
    let mut in_para = false;
    let mut cur_para = String::new();
    let mut cur_style: Option<String> = None;
    let mut in_text_node = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(XmlEvent::Start(ref e)) => {
                let name_bytes = e.name();
                let local = local_xml_name(name_bytes.as_ref().as_bytes());
                match local {
                    b"tbl" => {
                        in_table = true;
                        cur_table.clear();
                    }
                    b"tr" if in_table => {
                        in_row = true;
                        cur_row.clear();
                    }
                    b"tc" if in_row => {
                        in_cell = true;
                        cur_cell_text.clear();
                    }
                    b"p" => {
                        in_para = true;
                        cur_para.clear();
                        cur_style = None;
                    }
                    b"pStyle" if in_para => {
                        for attr in e.attributes().flatten() {
                            if local_xml_name(attr.key.as_ref().as_bytes()) == b"val" {
                                cur_style = Some(attr.value.into_owned());
                            }
                        }
                    }
                    b"t" if in_para => {
                        in_text_node = true;
                    }
                    b"tab" if in_para => cur_para.push('\t'),
                    b"br" if in_para => cur_para.push('\n'),
                    _ => {}
                }
            }
            Ok(XmlEvent::Empty(ref e)) => {
                let name_bytes = e.name();
                let local = local_xml_name(name_bytes.as_ref().as_bytes());
                match local {
                    b"pStyle" if in_para => {
                        for attr in e.attributes().flatten() {
                            if local_xml_name(attr.key.as_ref().as_bytes()) == b"val" {
                                cur_style = Some(attr.value.into_owned());
                            }
                        }
                    }
                    b"tab" if in_para => cur_para.push('\t'),
                    b"br" if in_para => cur_para.push('\n'),
                    _ => {}
                }
            }
            Ok(XmlEvent::Text(e)) => {
                if in_text_node && in_para {
                    let decoded = e.xml_content(quick_xml::XmlVersion::default());
                    cur_para.push_str(&decoded);
                }
            }
            Ok(XmlEvent::End(ref e)) => {
                let name_bytes = e.name();
                let local = local_xml_name(name_bytes.as_ref().as_bytes());
                match local {
                    b"t" => in_text_node = false,
                    b"p" if in_para => {
                        in_para = false;
                        let text = cur_para.trim().to_string();
                        if !text.is_empty() {
                            if in_cell {
                                if !cur_cell_text.is_empty() {
                                    cur_cell_text.push(' ');
                                }
                                cur_cell_text.push_str(&text);
                            } else {
                                paragraphs.push(text.clone());
                                let prefix = match cur_style.as_deref() {
                                    Some(s) if s.eq_ignore_ascii_case("Heading1") || s == "1" => "# ",
                                    Some(s) if s.eq_ignore_ascii_case("Heading2") || s == "2" => "## ",
                                    Some(s) if s.eq_ignore_ascii_case("Heading3") || s == "3" => "### ",
                                    Some(s) if s.eq_ignore_ascii_case("Title") => "# ",
                                    _ => "",
                                };
                                out_blocks.push(format!("{prefix}{text}"));
                            }
                        }
                    }
                    b"tc" if in_cell => {
                        in_cell = false;
                        cur_row.push(cur_cell_text.trim().to_string());
                    }
                    b"tr" if in_row => {
                        in_row = false;
                        if !cur_row.is_empty() {
                            cur_table.push(std::mem::take(&mut cur_row));
                        }
                    }
                    b"tbl" if in_table => {
                        in_table = false;
                        if !cur_table.is_empty() {
                            let md = render_markdown_table(&cur_table);
                            out_blocks.push(md);
                            tables.push(std::mem::take(&mut cur_table));
                        }
                    }
                    _ => {}
                }
            }
            Ok(XmlEvent::Eof) => break,
            Err(e) => return Err(format!("corrupt docx XML: {e}")),
            _ => {}
        }
        buf.clear();
    }

    Ok(DocxExtracted {
        markdown: out_blocks.join("\n\n"),
        paragraphs,
        tables,
    })
}

fn local_xml_name(raw: &[u8]) -> &[u8] {
    match raw.iter().rposition(|&b| b == b':') {
        Some(pos) => &raw[pos + 1..],
        None => raw,
    }
}

fn render_markdown_table(rows: &[Vec<String>]) -> String {
    if rows.is_empty() {
        return String::new();
    }
    let cols = rows.iter().map(Vec::len).max().unwrap_or(0);
    if cols == 0 {
        return String::new();
    }
    let mut lines = Vec::with_capacity(rows.len() + 1);
    for (i, r) in rows.iter().enumerate() {
        let mut cells = r.clone();
        cells.resize(cols, String::new());
        let escaped: Vec<String> = cells
            .into_iter()
            .map(|c| c.replace('|', "\\|").replace('\n', " "))
            .collect();
        lines.push(format!("| {} |", escaped.join(" | ")));
        if i == 0 {
            lines.push(format!("| {} |", vec!["---"; cols].join(" | ")));
        }
    }
    lines.join("\n")
}

pub fn extract_pdf_pages(bytes: &[u8]) -> Result<(u32, Vec<String>), String> {
    let mut doc =
        lopdf::Document::load_mem(bytes).map_err(|e| format!("corrupt PDF document: {e}"))?;
    if doc.is_encrypted()
        && doc.decrypt("").is_err() {
            return Err("encrypted PDF requires password".into());
        }
    let page_map = doc.get_pages();
    let page_count = page_map.len() as u32;
    let mut pages = Vec::with_capacity(page_map.len());
    for page_num in page_map.keys() {
        let txt = doc
            .extract_text(&[*page_num])
            .unwrap_or_default()
            .replace("\r\n", "\n")
            .trim()
            .to_string();
        pages.push(txt);
    }
    Ok((page_count, pages))
}

pub fn preview_document_bytes(
    artifact_id: &str,
    title: &str,
    mime: &str,
    bytes: &[u8],
    sheet_index: usize,
    offset: usize,
    limit: usize,
) -> DocumentPreviewPayload {
    let kind = detect_doc_kind(title, mime);
    match kind {
        "spreadsheet" => match parse_spreadsheet_sheet(bytes, sheet_index, offset, limit) {
            Ok((sheet_names, idx, headers, rows, total_rows, _formulas, _errs)) => {
                DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode: ArtifactPreviewMode::SheetTable,
                    text: None,
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: Some(SheetPreviewPage {
                        artifact_id: artifact_id.to_string(),
                        sheet_names,
                        sheet_index: idx,
                        headers,
                        rows,
                        offset,
                        total_rows,
                    }),
                    reason: None,
                }
            }
            Err(err) => DocumentPreviewPayload {
                artifact_id: artifact_id.to_string(),
                mode: ArtifactPreviewMode::DownloadOnly,
                text: Some(err.clone()),
                page_count: None,
                page_urls: Vec::new(),
                sheet: None,
                reason: Some(err),
            },
        },
        "csv" | "tsv" => {
            let delim = if kind == "tsv" { '\t' } else { ',' };
            match parse_csv_or_tsv(bytes, delim, offset, limit) {
                Ok((headers, rows, total_rows)) => DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode: ArtifactPreviewMode::SheetTable,
                    text: None,
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: Some(SheetPreviewPage {
                        artifact_id: artifact_id.to_string(),
                        sheet_names: vec![title.to_string()],
                        sheet_index: 0,
                        headers,
                        rows,
                        offset,
                        total_rows,
                    }),
                    reason: None,
                },
                Err(err) => DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode: ArtifactPreviewMode::DownloadOnly,
                    text: Some(err.clone()),
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: None,
                    reason: Some(err),
                },
            }
        }
        "pdf" => match extract_pdf_pages(bytes) {
            Ok((page_count, pages)) => DocumentPreviewPayload {
                artifact_id: artifact_id.to_string(),
                mode: ArtifactPreviewMode::PdfPages,
                text: Some(pages.join("\u{c}")),
                page_count: Some(page_count),
                page_urls: Vec::new(),
                sheet: None,
                reason: None,
            },
            Err(err) => DocumentPreviewPayload {
                artifact_id: artifact_id.to_string(),
                mode: ArtifactPreviewMode::DownloadOnly,
                text: Some(err.clone()),
                page_count: None,
                page_urls: Vec::new(),
                sheet: None,
                reason: Some(err),
            },
        },
        "docx" => match parse_docx_bytes(bytes) {
            Ok(extracted) => DocumentPreviewPayload {
                artifact_id: artifact_id.to_string(),
                mode: ArtifactPreviewMode::Markdown,
                text: Some(truncate_utf8(&extracted.markdown, MAX_PREVIEW_TEXT_BYTES)),
                page_count: None,
                page_urls: Vec::new(),
                sheet: None,
                reason: None,
            },
            Err(err) => DocumentPreviewPayload {
                artifact_id: artifact_id.to_string(),
                mode: ArtifactPreviewMode::DownloadOnly,
                text: Some(err.clone()),
                page_count: None,
                page_urls: Vec::new(),
                sheet: None,
                reason: Some(err),
            },
        },
        "markdown" | "html" | "text" => match std::str::from_utf8(bytes) {
            Ok(txt) => {
                let mode = match kind {
                    "markdown" => ArtifactPreviewMode::Markdown,
                    "html" => ArtifactPreviewMode::Html,
                    _ => ArtifactPreviewMode::Text,
                };
                DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode,
                    text: Some(truncate_utf8(txt, MAX_PREVIEW_TEXT_BYTES)),
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: None,
                    reason: None,
                }
            }
            Err(_) => {
                let reason = "file is not valid UTF-8 text".to_string();
                DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode: ArtifactPreviewMode::DownloadOnly,
                    text: Some(reason.clone()),
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: None,
                    reason: Some(reason),
                }
            }
        },
        "image" => DocumentPreviewPayload {
            artifact_id: artifact_id.to_string(),
            mode: ArtifactPreviewMode::Image,
            text: None,
            page_count: None,
            page_urls: Vec::new(),
            sheet: None,
            reason: None,
        },
        "video" => DocumentPreviewPayload {
            artifact_id: artifact_id.to_string(),
            mode: ArtifactPreviewMode::Video,
            text: None,
            page_count: None,
            page_urls: Vec::new(),
            sheet: None,
            reason: None,
        },
        _ => {
            if let Ok(txt) = std::str::from_utf8(bytes) {
                DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode: ArtifactPreviewMode::Text,
                    text: Some(truncate_utf8(txt, MAX_PREVIEW_TEXT_BYTES)),
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: None,
                    reason: None,
                }
            } else {
                let reason = format!("unsupported binary format (`{mime}`), please download original");
                DocumentPreviewPayload {
                    artifact_id: artifact_id.to_string(),
                    mode: ArtifactPreviewMode::DownloadOnly,
                    text: Some(reason.clone()),
                    page_count: None,
                    page_urls: Vec::new(),
                    sheet: None,
                    reason: Some(reason),
                }
            }
        }
    }
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n\n[truncated]", &s[..end])
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetInspection {
    pub name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub formulas: BTreeMap<String, String>,
    pub formula_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInspection {
    pub format: String,
    pub size_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet_names: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sheets: Vec<SheetInspection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pages: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn inspect_document_bytes(
    name: &str,
    mime: &str,
    bytes: &[u8],
    sheet_index: Option<usize>,
    offset: usize,
    limit: usize,
    page_1_based: Option<usize>,
) -> DocumentInspection {
    let kind = detect_doc_kind(name, mime);
    match kind {
        "spreadsheet" => {
            let cursor = Cursor::new(bytes);
            match calamine::open_workbook_auto_from_rs(cursor) {
                Ok(wb) => {
                    let all_names = wb.sheet_names();
                    let target_indices: Vec<usize> = match sheet_index {
                        Some(i) if i < all_names.len() => vec![i],
                        Some(i) => {
                            return DocumentInspection {
                                format: "xlsx".into(),
                                size_bytes: bytes.len(),
                                sheet_names: Some(all_names.clone()),
                                sheets: Vec::new(),
                                page_count: None,
                                pages: Vec::new(),
                                text: None,
                                error: Some(format!("sheetIndex {i} out of range")),
                            };
                        }
                        None => (0..all_names.len()).collect(),
                    };
                    let mut sheets = Vec::new();
                    for idx in target_indices {
                        if let Ok((names, _, headers, rows, total_rows, formulas, formula_errors)) =
                            parse_spreadsheet_sheet(bytes, idx, offset, limit)
                        {
                            sheets.push(SheetInspection {
                                name: names[idx].clone(),
                                headers,
                                rows,
                                total_rows,
                                formulas,
                                formula_errors,
                            });
                        }
                    }
                    DocumentInspection {
                        format: "xlsx".into(),
                        size_bytes: bytes.len(),
                        sheet_names: Some(all_names),
                        sheets,
                        page_count: None,
                        pages: Vec::new(),
                        text: None,
                        error: None,
                    }
                }
                Err(e) => DocumentInspection {
                    format: "xlsx".into(),
                    size_bytes: bytes.len(),
                    sheet_names: None,
                    sheets: Vec::new(),
                    page_count: None,
                    pages: Vec::new(),
                    text: None,
                    error: Some(format!("corrupt spreadsheet: {e}")),
                },
            }
        }
        "csv" | "tsv" => {
            let delim = if kind == "tsv" { '\t' } else { ',' };
            match parse_csv_or_tsv(bytes, delim, offset, limit) {
                Ok((headers, rows, total_rows)) => DocumentInspection {
                    format: kind.into(),
                    size_bytes: bytes.len(),
                    sheet_names: Some(vec![name.to_string()]),
                    sheets: vec![SheetInspection {
                        name: name.to_string(),
                        headers,
                        rows,
                        total_rows,
                        formulas: BTreeMap::new(),
                        formula_errors: Vec::new(),
                    }],
                    page_count: None,
                    pages: Vec::new(),
                    text: None,
                    error: None,
                },
                Err(err) => DocumentInspection {
                    format: kind.into(),
                    size_bytes: bytes.len(),
                    sheet_names: None,
                    sheets: Vec::new(),
                    page_count: None,
                    pages: Vec::new(),
                    text: None,
                    error: Some(err),
                },
            }
        }
        "docx" => match parse_docx_bytes(bytes) {
            Ok(doc) => DocumentInspection {
                format: "docx".into(),
                size_bytes: bytes.len(),
                sheet_names: None,
                sheets: Vec::new(),
                page_count: None,
                pages: Vec::new(),
                text: Some(truncate_utf8(&doc.markdown, 64 * 1024)),
                error: None,
            },
            Err(err) => DocumentInspection {
                format: "docx".into(),
                size_bytes: bytes.len(),
                sheet_names: None,
                sheets: Vec::new(),
                page_count: None,
                pages: Vec::new(),
                text: None,
                error: Some(err),
            },
        },
        "pdf" => match extract_pdf_pages(bytes) {
            Ok((page_count, pages)) => {
                let selected = if let Some(p) = page_1_based {
                    if p >= 1 && p <= pages.len() {
                        vec![pages[p - 1].clone()]
                    } else {
                        Vec::new()
                    }
                } else {
                    pages
                };
                DocumentInspection {
                    format: "pdf".into(),
                    size_bytes: bytes.len(),
                    sheet_names: None,
                    sheets: Vec::new(),
                    page_count: Some(page_count),
                    pages: selected,
                    text: None,
                    error: None,
                }
            }
            Err(err) => DocumentInspection {
                format: "pdf".into(),
                size_bytes: bytes.len(),
                sheet_names: None,
                sheets: Vec::new(),
                page_count: None,
                pages: Vec::new(),
                text: None,
                error: Some(err),
            },
        },
        _ => match std::str::from_utf8(bytes) {
            Ok(txt) => DocumentInspection {
                format: kind.into(),
                size_bytes: bytes.len(),
                sheet_names: None,
                sheets: Vec::new(),
                page_count: None,
                pages: Vec::new(),
                text: Some(truncate_utf8(txt, 64 * 1024)),
                error: None,
            },
            Err(_) => DocumentInspection {
                format: "binary".into(),
                size_bytes: bytes.len(),
                sheet_names: None,
                sheets: Vec::new(),
                page_count: None,
                pages: Vec::new(),
                text: None,
                error: Some(format!("binary file ({} bytes, mime={mime})", bytes.len())),
            },
        },
    }
}

/// Concise text summary injected into LLM context for attached files / contextRefs.
pub fn summarize_document_for_context(name: &str, mime: &str, bytes: &[u8]) -> String {
    let insp = inspect_document_bytes(name, mime, bytes, None, 0, 25, None);
    if let Some(err) = insp.error {
        return format!("[{name}: {err}]");
    }
    if !insp.sheets.is_empty() {
        let mut out = format!(
            "[{name} ({}, {} sheet(s))]",
            insp.format,
            insp.sheets.len()
        );
        for s in insp.sheets.iter().take(4) {
            let _ = write!(
                out,
                "\nSheet `{}` ({} data rows): headers={:?}",
                s.name, s.total_rows, s.headers
            );
            for (i, r) in s.rows.iter().take(12).enumerate() {
                let _ = write!(out, "\n  row {}: {:?}", i + 1, r);
            }
            if !s.formulas.is_empty() {
                let sample: Vec<String> = s
                    .formulas
                    .iter()
                    .take(8)
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect();
                let _ = write!(out, "\n  formulas: {}", sample.join(", "));
            }
        }
        return out;
    }
    if !insp.pages.is_empty() {
        let pc = insp.page_count.unwrap_or(insp.pages.len() as u32);
        let preview: String = insp
            .pages
            .iter()
            .enumerate()
            .take(5)
            .map(|(i, p)| format!("--- Page {} ---\n{}", i + 1, truncate_utf8(p, 1200)))
            .collect::<Vec<_>>()
            .join("\n");
        return format!("[{name} (pdf, {pc} page(s))]\n{preview}");
    }
    if let Some(txt) = insp.text {
        return format!("[{name} ({})]\n{}", insp.format, truncate_utf8(&txt, 4096));
    }
    format!("[{name} ({}, {} bytes)]", insp.format, insp.size_bytes)
}

// ============================================================================
// Office Document Creation (XLSX / DOCX / PDF)
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeSheetSpec {
    pub name: String,
    #[serde(default)]
    pub headers: Vec<String>,
    #[serde(default)]
    pub rows: Vec<Vec<serde_json::Value>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OfficeSectionSpec {
    Heading {
        #[serde(default = "default_heading_level")]
        level: u8,
        text: String,
    },
    Paragraph {
        text: String,
    },
    Bullets {
        items: Vec<String>,
    },
    Table {
        #[serde(default)]
        headers: Vec<String>,
        rows: Vec<Vec<String>>,
    },
}

fn default_heading_level() -> u8 {
    1
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOfficeDocSpec {
    pub path: String,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub sheets: Vec<OfficeSheetSpec>,
    #[serde(default)]
    pub sections: Vec<OfficeSectionSpec>,
    #[serde(default)]
    pub content: Option<String>,
}

pub struct GeneratedOfficeDoc {
    pub format: String,
    pub bytes: Vec<u8>,
    pub page_count: Option<u32>,
    pub note: Option<String>,
}

pub fn create_office_doc_bytes(spec: &CreateOfficeDocSpec) -> Result<GeneratedOfficeDoc, String> {
    let fmt = spec
        .format
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            Path::new(&spec.path)
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
        })
        .ok_or_else(|| "could not determine office doc format (xlsx, docx, or pdf)".to_string())?;

    match fmt.as_str() {
        "xlsx" => {
            let bytes = build_xlsx_bytes(spec)?;
            Ok(GeneratedOfficeDoc {
                format: "xlsx".into(),
                bytes,
                page_count: None,
                note: None,
            })
        }
        "docx" => {
            let sections = normalize_sections(spec);
            let bytes = build_docx_bytes(spec.title.as_deref(), &sections)?;
            Ok(GeneratedOfficeDoc {
                format: "docx".into(),
                bytes,
                page_count: None,
                note: None,
            })
        }
        "pdf" => {
            let sections = normalize_sections(spec);
            let (bytes, page_count, note) = build_pdf_bytes(spec.title.as_deref(), &sections)?;
            Ok(GeneratedOfficeDoc {
                format: "pdf".into(),
                bytes,
                page_count: Some(page_count),
                note,
            })
        }
        other => Err(format!("unsupported office doc format `{other}` (expected xlsx, docx, or pdf)")),
    }
}

fn normalize_sections(spec: &CreateOfficeDocSpec) -> Vec<OfficeSectionSpec> {
    if !spec.sections.is_empty() {
        return spec.sections.clone();
    }
    let mut out = Vec::new();
    let Some(content) = spec.content.as_deref() else {
        return out;
    };
    let lines: Vec<&str> = content.lines().collect();
    let mut i = 0usize;
    let mut bullets: Vec<String> = Vec::new();
    let flush_bullets = |b: &mut Vec<String>, out: &mut Vec<OfficeSectionSpec>| {
        if !b.is_empty() {
            out.push(OfficeSectionSpec::Bullets {
                items: std::mem::take(b),
            });
        }
    };

    while i < lines.len() {
        let line = lines[i].trim();
        if line.is_empty() {
            flush_bullets(&mut bullets, &mut out);
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("### ") {
            flush_bullets(&mut bullets, &mut out);
            out.push(OfficeSectionSpec::Heading {
                level: 3,
                text: rest.trim().to_string(),
            });
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("## ") {
            flush_bullets(&mut bullets, &mut out);
            out.push(OfficeSectionSpec::Heading {
                level: 2,
                text: rest.trim().to_string(),
            });
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("# ") {
            flush_bullets(&mut bullets, &mut out);
            out.push(OfficeSectionSpec::Heading {
                level: 1,
                text: rest.trim().to_string(),
            });
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
            bullets.push(rest.trim().to_string());
            i += 1;
            continue;
        }
        if line.starts_with('|') && line.ends_with('|') {
            flush_bullets(&mut bullets, &mut out);
            let mut tbl_rows: Vec<Vec<String>> = Vec::new();
            while i < lines.len() {
                let l = lines[i].trim();
                if !(l.starts_with('|') && l.ends_with('|')) {
                    break;
                }
                let inner = &l[1..l.len() - 1];
                let cells: Vec<String> = inner.split('|').map(|c| c.trim().to_string()).collect();
                let is_sep = cells
                    .iter()
                    .all(|c| !c.is_empty() && c.chars().all(|ch| ch == '-' || ch == ':' || ch == ' '));
                if !is_sep {
                    tbl_rows.push(cells);
                }
                i += 1;
            }
            if !tbl_rows.is_empty() {
                let headers = tbl_rows.remove(0);
                out.push(OfficeSectionSpec::Table {
                    headers,
                    rows: tbl_rows,
                });
            }
            continue;
        }
        flush_bullets(&mut bullets, &mut out);
        out.push(OfficeSectionSpec::Paragraph {
            text: line.to_string(),
        });
        i += 1;
    }
    flush_bullets(&mut bullets, &mut out);
    out
}

fn build_xlsx_bytes(spec: &CreateOfficeDocSpec) -> Result<Vec<u8>, String> {
    let mut wb = Workbook::new();
    let header_fmt = Format::new()
        .set_bold()
        .set_background_color(rust_xlsxwriter::Color::RGB(0xEEF2F7));
    let pct_fmt = Format::new().set_num_format("0.0%");

    let sheets = if spec.sheets.is_empty() {
        vec![OfficeSheetSpec {
            name: spec.title.clone().unwrap_or_else(|| "Sheet1".into()),
            headers: Vec::new(),
            rows: Vec::new(),
        }]
    } else {
        spec.sheets.clone()
    };

    for sheet_spec in &sheets {
        let ws = wb.add_worksheet();
        let safe_name: String = sheet_spec
            .name
            .chars()
            .filter(|c| !matches!(c, '[' | ']' | '*' | '?' | '/' | '\\' | ':'))
            .take(31)
            .collect();
        let final_name = if safe_name.trim().is_empty() {
            "Sheet1".to_string()
        } else {
            safe_name
        };
        ws.set_name(&final_name)
            .map_err(|e| format!("invalid sheet name `{}`: {e}", sheet_spec.name))?;

        let mut row_idx: u32 = 0;
        let mut numeric_grid: BTreeMap<(u32, u16), f64> = BTreeMap::new();

        if !sheet_spec.headers.is_empty() {
            for (c_idx, h) in sheet_spec.headers.iter().enumerate() {
                ws.write_string_with_format(0, c_idx as u16, h, &header_fmt)
                    .map_err(|e| format!("xlsx write header failed: {e}"))?;
            }
            row_idx = 1;
        }

        for row in &sheet_spec.rows {
            for (c_idx, val) in row.iter().enumerate() {
                let c = c_idx as u16;
                write_xlsx_cell(
                    ws,
                    row_idx,
                    c,
                    val,
                    &pct_fmt,
                    &mut numeric_grid,
                    sheet_spec.headers.get(c_idx).map(String::as_str),
                )?;
            }
            row_idx += 1;
        }
        ws.autofit();
    }

    wb.save_to_buffer()
        .map_err(|e| format!("failed to serialize xlsx: {e}"))
}

fn write_xlsx_cell(
    ws: &mut rust_xlsxwriter::Worksheet,
    r: u32,
    c: u16,
    val: &serde_json::Value,
    pct_fmt: &Format,
    grid: &mut BTreeMap<(u32, u16), f64>,
    header_hint: Option<&str>,
) -> Result<(), String> {
    match val {
        serde_json::Value::Null => {}
        serde_json::Value::Bool(b) => {
            ws.write_boolean(r, c, *b)
                .map_err(|e| format!("xlsx write bool failed: {e}"))?;
        }
        serde_json::Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                grid.insert((r, c), f);
                ws.write_number(r, c, f)
                    .map_err(|e| format!("xlsx write number failed: {e}"))?;
            }
        }
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.starts_with('=') {
                let cached = eval_simple_formula(trimmed, grid);
                let mut f = Formula::new(trimmed);
                if let Some(res) = cached {
                    grid.insert((r, c), res);
                    f = f.set_result(format_clean_num(res));
                }
                let is_pct = header_hint.is_some_and(|h| h.contains('%') || h.contains("率"));
                if is_pct {
                    ws.write_formula_with_format(r, c, f, pct_fmt)
                        .map_err(|e| format!("xlsx write formula failed: {e}"))?;
                } else {
                    ws.write_formula(r, c, f)
                        .map_err(|e| format!("xlsx write formula failed: {e}"))?;
                }
            } else {
                ws.write_string(r, c, s)
                    .map_err(|e| format!("xlsx write string failed: {e}"))?;
            }
        }
        serde_json::Value::Object(map) => {
            let num_fmt_str = map
                .get("numFormat")
                .or_else(|| map.get("num_format"))
                .or_else(|| map.get("format"))
                .and_then(|v| v.as_str());
            let custom_fmt = num_fmt_str.map(|nf| Format::new().set_num_format(nf));

            if let Some(formula_str) = map.get("formula").and_then(|v| v.as_str()) {
                let expr = if formula_str.trim().starts_with('=') {
                    formula_str.trim().to_string()
                } else {
                    format!("={}", formula_str.trim())
                };
                let explicit_res = map
                    .get("cachedResult")
                    .or_else(|| map.get("result"))
                    .and_then(|v| v.as_f64());
                let cached = explicit_res.or_else(|| eval_simple_formula(&expr, grid));
                let mut f = Formula::new(&expr);
                if let Some(res) = cached {
                    grid.insert((r, c), res);
                    f = f.set_result(format_clean_num(res));
                }
                if let Some(ref fmt) = custom_fmt {
                    ws.write_formula_with_format(r, c, f, fmt)
                        .map_err(|e| format!("xlsx write formula failed: {e}"))?;
                } else {
                    ws.write_formula(r, c, f)
                        .map_err(|e| format!("xlsx write formula failed: {e}"))?;
                }
            } else if let Some(n) = map.get("value").and_then(|v| v.as_f64()) {
                grid.insert((r, c), n);
                if let Some(ref fmt) = custom_fmt {
                    ws.write_number_with_format(r, c, n, fmt)
                        .map_err(|e| format!("xlsx write number failed: {e}"))?;
                } else {
                    ws.write_number(r, c, n)
                        .map_err(|e| format!("xlsx write number failed: {e}"))?;
                }
            } else if let Some(s) = map.get("value").and_then(|v| v.as_str()) {
                ws.write_string(r, c, s)
                    .map_err(|e| format!("xlsx write string failed: {e}"))?;
            }
        }
        other => {
            ws.write_string(r, c, other.to_string())
                .map_err(|e| format!("xlsx write value failed: {e}"))?;
        }
    }
    Ok(())
}

fn format_clean_num(f: f64) -> String {
    if f.is_finite() && f.fract() == 0.0 && f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
        format!("{}", f as i64)
    } else {
        let s = format!("{f:.6}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn parse_a1_ref(s: &str) -> Option<(u32, u16)> {
    let s = s.trim().trim_start_matches('$');
    let mut col_str = String::new();
    let mut row_str = String::new();
    for ch in s.chars() {
        if ch == '$' {
            continue;
        }
        if ch.is_ascii_alphabetic() && row_str.is_empty() {
            col_str.push(ch.to_ascii_uppercase());
        } else if ch.is_ascii_digit() {
            row_str.push(ch);
        } else {
            return None;
        }
    }
    if col_str.is_empty() || row_str.is_empty() {
        return None;
    }
    let mut col: usize = 0;
    for b in col_str.bytes() {
        col = col * 26 + (b - b'A' + 1) as usize;
    }
    let row_1: u32 = row_str.parse().ok()?;
    if row_1 == 0 || col == 0 {
        return None;
    }
    Some((row_1 - 1, (col - 1) as u16))
}

fn eval_simple_formula(expr: &str, grid: &BTreeMap<(u32, u16), f64>) -> Option<f64> {
    let body = expr.trim().strip_prefix('=')?.trim();
    let mut p = FormulaParser {
        src: body.as_bytes(),
        pos: 0,
        grid,
    };
    let val = p.parse_expr()?;
    p.skip_ws();
    if p.pos == p.src.len() && val.is_finite() {
        Some(val)
    } else {
        None
    }
}

struct FormulaParser<'a> {
    src: &'a [u8],
    pos: usize,
    grid: &'a BTreeMap<(u32, u16), f64>,
}

impl<'a> FormulaParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.src.len() && self.src[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.src.get(self.pos).copied()
    }

    fn parse_expr(&mut self) -> Option<f64> {
        let mut lhs = self.parse_term()?;
        while let Some(op) = self.peek() {
            if op != b'+' && op != b'-' {
                break;
            }
            self.pos += 1;
            let rhs = self.parse_term()?;
            lhs = if op == b'+' { lhs + rhs } else { lhs - rhs };
        }
        Some(lhs)
    }

    fn parse_term(&mut self) -> Option<f64> {
        let mut lhs = self.parse_unary()?;
        while let Some(op) = self.peek() {
            if op != b'*' && op != b'/' {
                break;
            }
            self.pos += 1;
            let rhs = self.parse_unary()?;
            lhs = if op == b'*' {
                lhs * rhs
            } else if rhs != 0.0 {
                lhs / rhs
            } else {
                return None;
            };
        }
        Some(lhs)
    }

    fn parse_unary(&mut self) -> Option<f64> {
        match self.peek() {
            Some(b'+') => {
                self.pos += 1;
                self.parse_unary()
            }
            Some(b'-') => {
                self.pos += 1;
                self.parse_unary().map(|v| -v)
            }
            _ => self.parse_primary(),
        }
    }

    fn parse_primary(&mut self) -> Option<f64> {
        if self.peek() == Some(b'(') {
            self.pos += 1;
            let v = self.parse_expr()?;
            if self.peek() != Some(b')') {
                return None;
            }
            self.pos += 1;
            return Some(v);
        }
        let start = self.pos;
        if self.src.get(self.pos).is_some_and(|b| b.is_ascii_digit() || *b == b'.') {
            while self.pos < self.src.len()
                && (self.src[self.pos].is_ascii_digit() || self.src[self.pos] == b'.')
            {
                self.pos += 1;
            }
            let num_s = std::str::from_utf8(&self.src[start..self.pos]).ok()?;
            return num_s.parse::<f64>().ok();
        }
        while self.pos < self.src.len()
            && (self.src[self.pos].is_ascii_alphanumeric() || self.src[self.pos] == b'$' || self.src[self.pos] == b'_')
        {
            self.pos += 1;
        }
        let ident = std::str::from_utf8(&self.src[start..self.pos]).ok()?;
        if ident.is_empty() {
            return None;
        }
        if self.peek() == Some(b'(') {
            self.pos += 1;
            let upper = ident.to_ascii_uppercase();
            if upper == "ROUND" {
                let val = self.parse_expr()?;
                if self.peek() == Some(b',') {
                    self.pos += 1;
                    let digits = self.parse_expr()?.round() as i32;
                    if self.peek() != Some(b')') {
                        return None;
                    }
                    self.pos += 1;
                    let factor = 10f64.powi(digits);
                    return Some((val * factor).round() / factor);
                }
                return None;
            }
            let mut vals = Vec::new();
            if self.peek() != Some(b')') {
                loop {
                    self.skip_ws();
                    let arg_start = self.pos;
                    let mut depth = 0usize;
                    let mut has_colon = false;
                    while self.pos < self.src.len() {
                        let b = self.src[self.pos];
                        if b == b'(' {
                            depth += 1;
                        } else if b == b')' {
                            if depth == 0 {
                                break;
                            }
                            depth -= 1;
                        } else if b == b',' && depth == 0 {
                            break;
                        } else if b == b':' && depth == 0 {
                            has_colon = true;
                        }
                        self.pos += 1;
                    }
                    if has_colon {
                        let range_str = std::str::from_utf8(&self.src[arg_start..self.pos]).ok()?.trim();
                        let (a, b) = range_str.split_once(':')?;
                        let (r1, c1) = parse_a1_ref(a)?;
                        let (r2, c2) = parse_a1_ref(b)?;
                        for r in r1.min(r2)..=r1.max(r2) {
                            for c in c1.min(c2)..=c1.max(c2) {
                                if let Some(&v) = self.grid.get(&(r, c)) {
                                    vals.push(v);
                                }
                            }
                        }
                    } else {
                        let saved_end = self.pos;
                        self.pos = arg_start;
                        let mut sub = FormulaParser {
                            src: &self.src[..saved_end],
                            pos: arg_start,
                            grid: self.grid,
                        };
                        let v = sub.parse_expr()?;
                        vals.push(v);
                        self.pos = saved_end;
                    }
                    if self.peek() == Some(b',') {
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
            }
            if self.peek() != Some(b')') {
                return None;
            }
            self.pos += 1;
            return match upper.as_str() {
                "SUM" => Some(vals.iter().sum()),
                "AVERAGE" | "AVG" => Some(if vals.is_empty() { 0.0 } else { vals.iter().sum::<f64>() / vals.len() as f64 }),
                "MIN" => Some(vals.into_iter().reduce(f64::min).unwrap_or(0.0)),
                "MAX" => Some(vals.into_iter().reduce(f64::max).unwrap_or(0.0)),
                "COUNT" => Some(vals.len() as f64),
                _ => None,
            };
        }
        let key = parse_a1_ref(ident)?;
        self.grid.get(&key).copied()
    }
}

fn build_docx_bytes(title: Option<&str>, sections: &[OfficeSectionSpec]) -> Result<Vec<u8>, String> {
    let mut doc_xml = Vec::<u8>::new();
    {
        let mut w = XmlWriter::new(&mut doc_xml);
        w.write_event(XmlEvent::Decl(quick_xml::events::BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(|e| e.to_string())?;

        let mut root = quick_xml::events::BytesStart::new("w:document");
        root.push_attribute((
            "xmlns:w",
            "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        ));
        w.write_event(XmlEvent::Start(root)).map_err(|e| e.to_string())?;
        w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:body")))
            .map_err(|e| e.to_string())?;

        if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
            write_docx_paragraph(&mut w, t, Some("Title"), false)?;
        }

        for sec in sections {
            match sec {
                OfficeSectionSpec::Heading { level, text } => {
                    let style = match level {
                        1 => "Heading1",
                        2 => "Heading2",
                        _ => "Heading3",
                    };
                    write_docx_paragraph(&mut w, text, Some(style), true)?;
                }
                OfficeSectionSpec::Paragraph { text } => {
                    write_docx_paragraph(&mut w, text, None, false)?;
                }
                OfficeSectionSpec::Bullets { items } => {
                    for item in items {
                        write_docx_paragraph(&mut w, &format!("• {item}"), None, false)?;
                    }
                }
                OfficeSectionSpec::Table { headers, rows } => {
                    write_docx_table(&mut w, headers, rows)?;
                }
            }
        }

        w.write_event(XmlEvent::Empty(quick_xml::events::BytesStart::new("w:sectPr")))
            .map_err(|e| e.to_string())?;
        w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:body")))
            .map_err(|e| e.to_string())?;
        w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:document")))
            .map_err(|e| e.to_string())?;
    }

    let mut out = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut out);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"#;

        let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;

        let doc_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;

        let styles_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="30"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>"#;

        zip.start_file("[Content_Types].xml", opts).map_err(|e| e.to_string())?;
        zip.write_all(content_types.as_bytes()).map_err(|e| e.to_string())?;

        zip.start_file("_rels/.rels", opts).map_err(|e| e.to_string())?;
        zip.write_all(root_rels.as_bytes()).map_err(|e| e.to_string())?;

        zip.start_file("word/_rels/document.xml.rels", opts).map_err(|e| e.to_string())?;
        zip.write_all(doc_rels.as_bytes()).map_err(|e| e.to_string())?;

        zip.start_file("word/styles.xml", opts).map_err(|e| e.to_string())?;
        zip.write_all(styles_xml.as_bytes()).map_err(|e| e.to_string())?;

        zip.start_file("word/document.xml", opts).map_err(|e| e.to_string())?;
        zip.write_all(&doc_xml).map_err(|e| e.to_string())?;

        zip.finish().map_err(|e| e.to_string())?;
    }
    Ok(out.into_inner())
}

fn write_docx_paragraph(
    w: &mut XmlWriter<&mut Vec<u8>>,
    text: &str,
    style: Option<&str>,
    bold: bool,
) -> Result<(), String> {
    w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:p")))
        .map_err(|e| e.to_string())?;
    if let Some(st) = style {
        w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:pPr")))
            .map_err(|e| e.to_string())?;
        let mut pstyle = quick_xml::events::BytesStart::new("w:pStyle");
        pstyle.push_attribute(("w:val", st));
        w.write_event(XmlEvent::Empty(pstyle)).map_err(|e| e.to_string())?;
        w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:pPr")))
            .map_err(|e| e.to_string())?;
    }
    w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:r")))
        .map_err(|e| e.to_string())?;
    if bold {
        w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:rPr")))
            .map_err(|e| e.to_string())?;
        w.write_event(XmlEvent::Empty(quick_xml::events::BytesStart::new("w:b")))
            .map_err(|e| e.to_string())?;
        w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:rPr")))
            .map_err(|e| e.to_string())?;
    }
    let mut t_elem = quick_xml::events::BytesStart::new("w:t");
    t_elem.push_attribute(("xml:space", "preserve"));
    w.write_event(XmlEvent::Start(t_elem)).map_err(|e| e.to_string())?;
    w.write_event(XmlEvent::Text(quick_xml::events::BytesText::new(text)))
        .map_err(|e| e.to_string())?;
    w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:t")))
        .map_err(|e| e.to_string())?;
    w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:r")))
        .map_err(|e| e.to_string())?;
    w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:p")))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn write_docx_table(
    w: &mut XmlWriter<&mut Vec<u8>>,
    headers: &[String],
    rows: &[Vec<String>],
) -> Result<(), String> {
    w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:tbl")))
        .map_err(|e| e.to_string())?;
    if !headers.is_empty() {
        write_docx_table_row(w, headers, true)?;
    }
    for row in rows {
        write_docx_table_row(w, row, false)?;
    }
    w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:tbl")))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn write_docx_table_row(
    w: &mut XmlWriter<&mut Vec<u8>>,
    cells: &[String],
    bold: bool,
) -> Result<(), String> {
    w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:tr")))
        .map_err(|e| e.to_string())?;
    for cell in cells {
        w.write_event(XmlEvent::Start(quick_xml::events::BytesStart::new("w:tc")))
            .map_err(|e| e.to_string())?;
        write_docx_paragraph(w, cell, None, bold)?;
        w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:tc")))
            .map_err(|e| e.to_string())?;
    }
    w.write_event(XmlEvent::End(quick_xml::events::BytesEnd::new("w:tr")))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn load_system_pdf_font() -> Option<KrillaFont> {
    PDF_FONT_CACHE
        .get_or_init(|| {
            let mut candidates: Vec<PathBuf> = Vec::new();
            if let Ok(env_p) = std::env::var("OKA_PDF_FONT_PATH")
                && !env_p.trim().is_empty() {
                    candidates.push(PathBuf::from(env_p));
                }
            candidates.extend([
                PathBuf::from(r"C:\Windows\Fonts\msyh.ttc"),
                PathBuf::from(r"C:\Windows\Fonts\simhei.ttf"),
                PathBuf::from(r"C:\Windows\Fonts\Deng.ttf"),
                PathBuf::from(r"C:\Windows\Fonts\NotoSansSC-VF.ttf"),
                PathBuf::from(r"C:\Windows\Fonts\simsun.ttc"),
                PathBuf::from(r"C:\Windows\Fonts\arial.ttf"),
                PathBuf::from("/System/Library/Fonts/PingFang.ttc"),
                PathBuf::from("/System/Library/Fonts/STHeiti Medium.ttc"),
                PathBuf::from("/Library/Fonts/Arial Unicode.ttf"),
                PathBuf::from("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
                PathBuf::from("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc"),
                PathBuf::from("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
                PathBuf::from("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
            ]);
            for path in candidates {
                if let Ok(bytes) = std::fs::read(&path)
                    && let Some(font) = KrillaFont::new(Arc::new(bytes).into(), 0) {
                        return Some(font);
                    }
            }
            None
        })
        .clone()
}

fn wrap_line_for_pdf(line: &str, max_units: usize) -> Vec<String> {
    let mut wrapped = Vec::new();
    for raw_seg in line.split('\n') {
        let seg = raw_seg.strip_suffix('\r').unwrap_or(raw_seg);
        let mut cur = String::new();
        let mut cur_units = 0usize;
        for ch in seg.chars() {
            let w = if ch.is_ascii() { 1 } else { 2 };
            if cur_units + w > max_units && !cur.is_empty() {
                wrapped.push(std::mem::take(&mut cur));
                cur_units = 0;
            }
            cur.push(ch);
            cur_units += w;
        }
        wrapped.push(cur);
    }
    if wrapped.is_empty() {
        wrapped.push(String::new());
    }
    wrapped
}

fn build_pdf_bytes(
    title: Option<&str>,
    sections: &[OfficeSectionSpec],
) -> Result<(Vec<u8>, u32, Option<String>), String> {
    if let Some(font) = load_system_pdf_font() {
        return build_krilla_pdf(title, sections, font);
    }
    build_lopdf_builtin_pdf(title, sections)
}

fn build_krilla_pdf(
    title: Option<&str>,
    sections: &[OfficeSectionSpec],
    font: KrillaFont,
) -> Result<(Vec<u8>, u32, Option<String>), String> {
    const PAGE_W: f32 = 595.0;
    const PAGE_H: f32 = 842.0;
    const MARGIN_X: f32 = 48.0;
    const TOP_Y: f32 = 56.0;
    const BOTTOM_Y: f32 = 790.0;

    let mut items: Vec<(f32, f32, String, bool)> = Vec::new();
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        for line in wrap_line_for_pdf(t, 42) {
            items.push((18.0, 26.0, line, true));
        }
        items.push((10.0, 10.0, String::new(), false));
    }

    for sec in sections {
        match sec {
            OfficeSectionSpec::Heading { level, text } => {
                let (sz, lh, max_u) = match level {
                    1 => (15.0, 22.0, 50),
                    2 => (13.0, 20.0, 58),
                    _ => (11.5, 18.0, 64),
                };
                items.push((6.0, 8.0, String::new(), false));
                for line in wrap_line_for_pdf(text, max_u) {
                    items.push((sz, lh, line, true));
                }
            }
            OfficeSectionSpec::Paragraph { text } => {
                for line in wrap_line_for_pdf(text, 72) {
                    items.push((10.5, 16.0, line, false));
                }
                items.push((6.0, 6.0, String::new(), false));
            }
            OfficeSectionSpec::Bullets { items: bullets } => {
                for b in bullets {
                    for (idx, line) in wrap_line_for_pdf(&format!("• {b}"), 70).into_iter().enumerate() {
                        let txt = if idx == 0 { line } else { format!("  {line}") };
                        items.push((10.5, 16.0, txt, false));
                    }
                }
                items.push((6.0, 6.0, String::new(), false));
            }
            OfficeSectionSpec::Table { headers, rows } => {
                if !headers.is_empty() {
                    items.push((10.0, 16.0, headers.join("  |  "), true));
                    items.push((10.0, 12.0, "----------------------------------------".into(), false));
                }
                for row in rows {
                    for line in wrap_line_for_pdf(&row.join("  |  "), 72) {
                        items.push((10.0, 15.5, line, false));
                    }
                }
                items.push((6.0, 8.0, String::new(), false));
            }
        }
    }

    let mut doc = KrillaDocument::new();
    let mut page_count = 0u32;
    let mut idx = 0usize;

    let black_fill = Some(Fill {
        paint: rgb::Color::new(24, 24, 27).into(),
        ..Default::default()
    });
    let rule_stroke = Some(Stroke {
        paint: rgb::Color::new(210, 214, 220).into(),
        width: 0.75,
        ..Default::default()
    });

    while idx < items.len() || page_count == 0 {
        page_count += 1;
        let mut page = doc.start_page_with(PageSettings::from_wh(PAGE_W, PAGE_H).unwrap());
        let mut surface = page.surface();
        surface.set_fill(black_fill.clone());

        let mut y = TOP_Y;
        while idx < items.len() {
            let (sz, lh, ref text, is_heading) = items[idx];
            if y + lh > BOTTOM_Y && y > TOP_Y {
                break;
            }
            if !text.is_empty() {
                surface.draw_text(
                    Point::from_xy(MARGIN_X, y),
                    font.clone(),
                    sz,
                    text,
                    false,
                    TextDirection::LeftToRight,
                );
                if is_heading && sz >= 15.0 {
                    let mut pb = PathBuilder::new();
                    pb.move_to(MARGIN_X, y + 5.0);
                    pb.line_to(PAGE_W - MARGIN_X, y + 5.0);
                    if let Some(path) = pb.finish() {
                        surface.set_fill(None);
                        surface.set_stroke(rule_stroke.clone());
                        surface.draw_path(&path);
                        surface.set_stroke(None);
                        surface.set_fill(black_fill.clone());
                    }
                }
            }
            y += lh;
            idx += 1;
        }
        surface.draw_text(
            Point::from_xy(PAGE_W - MARGIN_X - 42.0, PAGE_H - 28.0),
            font.clone(),
            9.0,
            &format!("- {page_count} -"),
            false,
            TextDirection::LeftToRight,
        );
        surface.finish();
        page.finish();
    }

    let bytes = doc
        .finish()
        .map_err(|e| format!("failed to finalize PDF: {e:?}"))?;
    Ok((bytes, page_count, None))
}

fn build_lopdf_builtin_pdf(
    title: Option<&str>,
    sections: &[OfficeSectionSpec],
) -> Result<(Vec<u8>, u32, Option<String>), String> {
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};

    let mut lines: Vec<String> = Vec::new();
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(t.to_string());
        lines.push(String::new());
    }
    for sec in sections {
        match sec {
            OfficeSectionSpec::Heading { text, .. } | OfficeSectionSpec::Paragraph { text } => {
                for l in wrap_line_for_pdf(text, 76) {
                    lines.push(l);
                }
                lines.push(String::new());
            }
            OfficeSectionSpec::Bullets { items } => {
                for item in items {
                    for l in wrap_line_for_pdf(&format!("- {item}"), 76) {
                        lines.push(l);
                    }
                }
            }
            OfficeSectionSpec::Table { headers, rows } => {
                if !headers.is_empty() {
                    lines.push(headers.join(" | "));
                }
                for r in rows {
                    lines.push(r.join(" | "));
                }
            }
        }
    }
    if lines.is_empty() {
        lines.push(String::new());
    }

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    });
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! { "F1" => font_id },
    });

    let mut page_ids = Vec::new();
    for chunk in lines.chunks(42) {
        let mut ops = vec![
            Operation::new("BT", vec![]),
            Operation::new("Tf", vec!["F1".into(), 11.into()]),
            Operation::new("Td", vec![48.into(), 780.into()]),
        ];
        for (i, line) in chunk.iter().enumerate() {
            if i > 0 {
                ops.push(Operation::new("Td", vec![0.into(), (-16).into()]));
            }
            let ascii_safe: String = line
                .chars()
                .map(|c| if c.is_ascii() { c } else { '?' })
                .collect();
            ops.push(Operation::new("Tj", vec![Object::string_literal(ascii_safe)]));
        }
        ops.push(Operation::new("ET", vec![]));
        let content = Content { operations: ops };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().map_err(|e| e.to_string())?));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
        });
        page_ids.push(page_id.into());
    }
    let page_count = page_ids.len() as u32;
    let pages = dictionary! {
        "Type" => "Pages",
        "Kids" => page_ids,
        "Count" => page_count as i64,
        "Resources" => resources_id,
        "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
    };
    doc.objects.insert(pages_id, Object::Dictionary(pages));
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| e.to_string())?;
    Ok((
        out,
        page_count,
        Some("no system TTF font found; fell back to built-in Helvetica (non-ASCII replaced)".into()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emoji_validation_handles_zwj_skin_tone_and_rejects_words_and_multiples() {
        for valid in ["👀", "👍", "❤️", "👍🏽", "👨‍💻", "🇨🇳", "⭐", "1️⃣", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"] {
            assert!(validate_single_emoji(valid).is_ok(), "expected valid emoji: {valid}");
        }
        for invalid in ["", "   ", "ok", "hello", "a", "1", "!", "👍👀", "👍 👍", "你好", "🏻", "👍\u{200D}x"] {
            assert!(
                validate_single_emoji(invalid).is_err(),
                "expected rejection for `{invalid}`"
            );
        }
    }

    #[test]
    fn xlsx_nested_formulas_and_pdf_multiline_wrapping_work() {
        let spec = CreateOfficeDocSpec {
            path: "out/complex.xlsx".into(),
            format: Some("xlsx".into()),
            title: None,
            sheets: vec![OfficeSheetSpec {
                name: "Summary".into(),
                headers: vec!["Item".into(), "A".into(), "B".into(), "Weighted".into(), "Rounded".into()],
                rows: vec![
                    vec![serde_json::json!("X"), serde_json::json!(10), serde_json::json!(20), serde_json::json!("=(B2+C2)*2"), serde_json::json!("=ROUND((B2+C2)/7, 2)")],
                    vec![serde_json::json!("Total"), serde_json::json!("=SUM(B2:B2)"), serde_json::json!("=B2+C2+5"), serde_json::json!("=AVG(B2:C2)"), serde_json::json!("=MAX(B2,C2)")],
                ],
            }],
            sections: Vec::new(),
            content: None,
        };
        let xlsx = create_office_doc_bytes(&spec).unwrap();
        let prev = preview_document_bytes("x", "complex.xlsx", "", &xlsx.bytes, 0, 0, 50).sheet.unwrap();
        assert_eq!(prev.rows[0][3], "60");
        assert_eq!(prev.rows[0][4], "4.29");
        assert_eq!(prev.rows[1][2], "35");
        assert_eq!(prev.rows[1][3], "15");
        assert_eq!(prev.rows[1][4], "20");

        let wrapped = wrap_line_for_pdf("Line1\nLine2\r\nLine3", 40);
        assert_eq!(wrapped, vec!["Line1", "Line2", "Line3"]);
    }

    #[test]
    fn office_doc_roundtrips_xlsx_docx_and_pdf_with_cjk() {
        // 1. Multi-sheet XLSX with formulas
        let xlsx_spec = CreateOfficeDocSpec {
            path: "out/report.xlsx".into(),
            format: Some("xlsx".into()),
            title: Some("渠道汇总".into()),
            sheets: vec![
                OfficeSheetSpec {
                    name: "渠道总览".into(),
                    headers: vec!["渠道".into(), "曝光".into(), "转化".into(), "转化率".into()],
                    rows: vec![
                        vec![serde_json::json!("自然搜索"), serde_json::json!(1000), serde_json::json!(68), serde_json::json!("=C2/B2")],
                        vec![serde_json::json!("信息流"), serde_json::json!(2000), serde_json::json!(54), serde_json::json!("=C3/B3")],
                    ],
                },
                OfficeSheetSpec {
                    name: "月度明细".into(),
                    headers: vec!["月份".into(), "收入".into()],
                    rows: vec![vec![serde_json::json!("2026-12"), serde_json::json!(98500)]],
                },
            ],
            sections: Vec::new(),
            content: None,
        };
        let xlsx = create_office_doc_bytes(&xlsx_spec).unwrap();
        let p0 = preview_document_bytes("a1", "report.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", &xlsx.bytes, 0, 0, 50);
        assert_eq!(p0.mode, ArtifactPreviewMode::SheetTable);
        let s0 = p0.sheet.unwrap();
        assert_eq!(s0.sheet_names, vec!["渠道总览", "月度明细"]);
        assert_eq!(s0.rows.len(), 2);
        assert_eq!(s0.rows[0][0], "自然搜索");
        assert_eq!(s0.rows[0][3], "0.068");

        let insp = inspect_document_bytes("report.xlsx", "", &xlsx.bytes, Some(0), 0, 50, None);
        assert_eq!(insp.sheets[0].formulas.get("D2").map(String::as_str), Some("=C2/B2"));

        let p1 = preview_document_bytes("a1", "report.xlsx", "", &xlsx.bytes, 1, 0, 50);
        assert_eq!(p1.sheet.unwrap().rows[0], vec!["2026-12", "98500"]);

        // 2. DOCX roundtrip
        let docx_spec = CreateOfficeDocSpec {
            path: "out/summary.docx".into(),
            format: Some("docx".into()),
            title: Some("季度复盘".into()),
            sheets: Vec::new(),
            sections: vec![
                OfficeSectionSpec::Heading { level: 1, text: "核心结论".into() },
                OfficeSectionSpec::Paragraph { text: "自然搜索转化率提升 18.4%。".into() },
                OfficeSectionSpec::Table {
                    headers: vec!["渠道".into(), "ROI".into()],
                    rows: vec![vec!["自然搜索".into(), "5.90".into()]],
                },
            ],
            content: None,
        };
        let docx = create_office_doc_bytes(&docx_spec).unwrap();
        let docx_prev = preview_document_bytes("a2", "summary.docx", "", &docx.bytes, 0, 0, 50);
        let docx_txt = docx_prev.text.unwrap();
        assert!(docx_txt.contains("核心结论"));
        assert!(docx_txt.contains("自然搜索转化率提升 18.4%"));
        assert!(docx_txt.contains("5.90"));

        // 3. Multi-page PDF roundtrip
        let mut long_sections = vec![
            OfficeSectionSpec::Heading { level: 1, text: "季度分析报告".into() },
        ];
        for i in 0..60 {
            long_sections.push(OfficeSectionSpec::Paragraph {
                text: format!("第 {} 条明细：自然搜索渠道保持稳定增长与高转化效率。", i + 1),
            });
        }
        let pdf_spec = CreateOfficeDocSpec {
            path: "out/report.pdf".into(),
            format: Some("pdf".into()),
            title: Some("季度分析报告".into()),
            sheets: Vec::new(),
            sections: long_sections,
            content: None,
        };
        let pdf = create_office_doc_bytes(&pdf_spec).unwrap();
        let pdf_prev = preview_document_bytes("a3", "report.pdf", "application/pdf", &pdf.bytes, 0, 0, 50);
        assert_eq!(pdf_prev.mode, ArtifactPreviewMode::PdfPages);
        assert!(pdf_prev.page_count.unwrap_or(0) >= 2);
        let pdf_txt = pdf_prev.text.unwrap();
        assert!(pdf_txt.contains('\u{c}'));
        if load_system_pdf_font().is_some() {
            assert!(pdf_txt.contains("季度分析报告"), "extracted text: {pdf_txt}");
        }
    }

    #[test]
    fn corrupt_and_binary_files_return_download_only_with_reason() {
        let bad_xlsx = preview_document_bytes("x", "bad.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", b"not a zip", 0, 0, 50);
        assert_eq!(bad_xlsx.mode, ArtifactPreviewMode::DownloadOnly);
        assert!(bad_xlsx.reason.is_some());

        let bad_pdf = preview_document_bytes("x", "bad.pdf", "application/pdf", b"not pdf", 0, 0, 50);
        assert_eq!(bad_pdf.mode, ArtifactPreviewMode::DownloadOnly);
        assert!(bad_pdf.reason.is_some());

        let bin = preview_document_bytes("x", "blob.bin", "application/octet-stream", &[0x00, 0xff, 0x80], 0, 0, 50);
        assert_eq!(bin.mode, ArtifactPreviewMode::DownloadOnly);
        assert!(bin.reason.is_some());
    }
}
