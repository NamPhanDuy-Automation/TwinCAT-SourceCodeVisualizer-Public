pub mod tc3_xml;

use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlcObjectKind {
    Program,
    FunctionBlock,
    Function,
    Interface,
    Struct,
    Enum,
    Union,
    Alias,
    Gvl,
    Method,
    Property,
    PropertyGet,
    PropertySet,
    Action,
    Transition,
}

impl PlcObjectKind {
    pub fn format_kind(self) -> &'static str {
        match self {
            Self::Program => "Program",
            Self::FunctionBlock => "Function Block",
            Self::Function => "Function",
            Self::Interface => "Interface",
            Self::Struct => "Struct",
            Self::Enum => "Enum",
            Self::Union => "Union",
            Self::Alias => "Type",
            Self::Gvl => "GVL",
            Self::Method => "Method",
            Self::Property => "Property",
            Self::PropertyGet => "Get",
            Self::PropertySet => "Set",
            Self::Action => "Action",
            Self::Transition => "Transition",
        }
    }

    pub fn format_short_tag(self) -> &'static str {
        match self {
            Self::Method => "[M]",
            Self::Property => "[P]",
            Self::PropertyGet => "[Get]",
            Self::PropertySet => "[Set]",
            Self::Action => "[A]",
            Self::Transition => "[T]",
            Self::FunctionBlock => "[FB]",
            Self::Program => "[PRG]",
            Self::Function => "[FC]",
            Self::Interface => "[ITF]",
            Self::Gvl => "[GVL]",
            Self::Struct => "[DUT]",
            Self::Enum => "[ENUM]",
            Self::Union => "[UNION]",
            Self::Alias => "[TYPE]",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GitChangeKind {
    None,
    Modified,
    Added,
    Untracked,
    Renamed,
}

impl GitChangeKind {
    pub fn as_label(self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::Modified => Some("Modified"),
            Self::Added => Some("Added"),
            Self::Untracked => Some("Untracked"),
            Self::Renamed => Some("Renamed"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineRange {
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineMapping {
    pub physical_line: usize,
    pub physical_col_offset: usize,
}

#[derive(Debug, Clone, Default)]
pub struct LineMap {
    pub virtual_to_physical: Vec<LineMapping>,
}

impl LineMap {
    pub fn to_physical(&self, virtual_line: usize, virtual_col: usize) -> (usize, usize) {
        if let Some(mapping) = self.virtual_to_physical.get(virtual_line) {
            (mapping.physical_line, mapping.physical_col_offset + virtual_col)
        } else if let Some(last) = self.virtual_to_physical.last() {
            (last.physical_line, virtual_col)
        } else {
            (virtual_line, virtual_col)
        }
    }

    pub fn physical_line_1based(&self, virtual_line: usize) -> usize {
        self.to_physical(virtual_line, 0).0 + 1
    }
}

#[derive(Debug, Clone)]
pub struct PlcVariable {
    pub name: String,
    pub type_name: String,
    pub raw_type_text: String,
    pub initial_value: Option<String>,
    pub doc_comment: Option<String>,
    pub section: String,
    pub line: usize,
    pub start_col: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone)]
pub struct PlcSymbolIr {
    pub name: String,
    pub qualified_name: String,
    pub kind: PlcObjectKind,
    pub file_path: PathBuf,
    pub uri: String,
    pub line_range: LineRange,
    pub parent_qualified_name: Option<String>,
    pub extends_type: Option<String>,
    pub extends_types: Vec<String>,
    pub implements_types: Vec<String>,
    pub is_explicit_compile: bool,
    pub pragmas: Vec<String>,
    pub declaration_text: String,
    pub implementation_text: String,
    pub virtual_text: String,
    pub line_map: LineMap,
    pub header_end_line: usize,
    pub header_end_char: usize,
    pub declaration_start_line: usize,
    pub declaration_end_line: usize,
    pub implementation_start_line: usize,
    pub implementation_end_line: usize,
    pub var_ranges: Vec<LineRange>,
    pub variables: Vec<PlcVariable>,
    pub declaration_chains: Vec<crate::st::parser::ImplementationChainOccurrence>,
    pub implementation_chains: Vec<crate::st::parser::ImplementationChainOccurrence>,
    pub members: Vec<PlcSymbolIr>,
    pub git_status: GitChangeKind,
}

#[derive(Debug, Clone)]
pub struct PlcProjectIr {
    pub name: String,
    pub project_path: PathBuf,
    pub root_dir: PathBuf,
    pub root_objects: Vec<PlcSymbolIr>,
}

pub trait SourceAdapter: Send + Sync {
    fn supported_extensions(&self) -> &'static [&'static str];
    fn load_projects(&self, path: &Path) -> Vec<PlcProjectIr>;
    fn parse_file(&self, file_path: &Path) -> Vec<PlcSymbolIr>;
}

pub fn has_supported_extension(path: &Path, exts: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| exts.iter().any(|ext| e.eq_ignore_ascii_case(ext)))
        .unwrap_or(false)
}

/// Normalizes a filesystem path (canonicalizing nearest existing ancestor for deleted files) and strips Windows `\\?\` verbatim prefixes.
pub fn normalize_path(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    };

    let cleaned = clean_components(&abs);
    if let Ok(canon) = std::fs::canonicalize(&cleaned) {
        return strip_verbatim_prefix(&canon);
    }

    // If path was deleted (e.g., inside remove_file), canonicalize the nearest existing ancestor
    let mut cur = cleaned.as_path();
    let mut tail = Vec::new();
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        if let Some(parent) = cur.parent() {
            if let Ok(canon_parent) = std::fs::canonicalize(parent) {
                let mut rebuilt = strip_verbatim_prefix(&canon_parent);
                for seg in tail.iter().rev() {
                    rebuilt.push(seg);
                }
                return rebuilt;
            }
            cur = parent;
        } else {
            break;
        }
    }

    strip_verbatim_prefix(&cleaned)
}

fn clean_components(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if s.as_bytes()
        .get(..8)
        .map(|p| p.eq_ignore_ascii_case(br"\\?\UNC\"))
        .unwrap_or(false)
    {
        PathBuf::from(format!(r"\\{}", &s[8..]))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub fn normalize_path_key(path: &Path) -> String {
    normalize_path(path)
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase()
}

pub fn path_to_file_uri(path: &Path) -> String {
    let norm = normalize_path(path);
    let raw = norm.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 16);

    if raw.starts_with("//") {
        // UNC path //server/share/... -> file://server/share/...
        encoded.push_str("file:");
        for b in raw.as_bytes() {
            push_uri_path_byte(&mut encoded, *b);
        }
        return encoded;
    }

    if raw.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }

    let bytes = raw.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        // Keep Windows drive colon `C:` unencoded
        if idx == 1 && b == b':' && bytes[0].is_ascii_alphabetic() {
            encoded.push(':');
        } else {
            push_uri_path_byte(&mut encoded, b);
        }
    }

    encoded
}

fn push_uri_path_byte(out: &mut String, b: u8) {
    match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
            out.push(b as char);
        }
        _ => {
            out.push('%');
            out.push(hex_upper(b >> 4));
            out.push(hex_upper(b & 0x0F));
        }
    }
}

pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(hex_upper(b >> 4));
                out.push(hex_upper(b & 0x0F));
            }
        }
    }
    out
}

fn hex_upper(nibble: u8) -> char {
    match nibble & 0x0F {
        0..=9 => (b'0' + (nibble & 0x0F)) as char,
        10..=15 => (b'A' + (nibble & 0x0F) - 10) as char,
        _ => '0',
    }
}

pub fn strip_fragment(uri: &str) -> &str {
    match uri.find('#') {
        Some(idx) => &uri[..idx],
        None => uri,
    }
}

fn strip_ascii_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let pb = prefix.as_bytes();
    let head = s.as_bytes().get(..pb.len())?;
    if head.eq_ignore_ascii_case(pb) {
        s.get(pb.len()..)
    } else {
        None
    }
}

pub fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let base = strip_fragment(uri);

    if let Some(r) = strip_ascii_prefix_ignore_case(base, "file:////") {
        let decoded = percent_decode(r);
        #[cfg(windows)]
        {
            return Some(PathBuf::from(format!(r"\\{}", decoded.replace('/', "\\"))));
        }
        #[cfg(not(windows))]
        {
            return Some(PathBuf::from(format!("//{}", decoded)));
        }
    }

    let rest = if let Some(r) = strip_ascii_prefix_ignore_case(base, "file:///") {
        r
    } else {
        let r = strip_ascii_prefix_ignore_case(base, "file://")?;
        // Handle file://C:/... vs file://server/share/...
        let bytes = r.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            r
        } else {
            let decoded = percent_decode(r);
            #[cfg(windows)]
            {
                return Some(PathBuf::from(format!(r"\\{}", decoded.replace('/', "\\"))));
            }
            #[cfg(not(windows))]
            {
                return Some(PathBuf::from(format!("//{}", decoded)));
            }
        }
    };

    let decoded = percent_decode(rest);
    #[cfg(windows)]
    {
        let win = decoded.replace('/', "\\");
        Some(PathBuf::from(win))
    }
    #[cfg(not(windows))]
    {
        let unix = if decoded.starts_with('/') {
            decoded
        } else {
            format!("/{}", decoded)
        };
        Some(PathBuf::from(unix))
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
