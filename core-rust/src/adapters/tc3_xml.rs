use crate::adapters::{
    encode_uri_component, normalize_path, normalize_path_key, path_to_file_uri, LineMap,
    LineMapping, LineRange, PlcObjectKind, PlcProjectIr, PlcSymbolIr, SourceAdapter,
};
use crate::st::lexer::{tokenize, StTokenKind};
use crate::st::parser::{analyze_symbol, is_var_section_keyword};
use rayon::prelude::*;
use roxmltree::{Document, Node};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

const SUPPORTED_EXTS: &[&str] = &["tcpou", "tcdut", "tcgvl", "tcio"];
const MAX_SCAN_DEPTH: usize = 32;
const MAX_XTI_DEPTH: usize = 16;

pub struct Tc3XmlAdapter;

impl Tc3XmlAdapter {
    pub fn new() -> Self {
        Self
    }

    pub fn is_supported_source_file(path: &Path) -> bool {
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| {
                SUPPORTED_EXTS
                    .iter()
                    .any(|ext| e.eq_ignore_ascii_case(ext))
            })
            .unwrap_or(false)
    }

    fn load_from_directory(&self, root_dir: &Path) -> Vec<PlcProjectIr> {
        if !root_dir.is_dir() {
            return Vec::new();
        }

        let mut plc_projs = Vec::new();
        collect_files_by_ext(root_dir, &["plcproj"], &mut plc_projs, 0);
        plc_projs.sort_by_key(|a| normalize_path_key(a));

        if !plc_projs.is_empty() {
            return plc_projs
                .into_iter()
                .map(|p| self.load_plcproj(&p))
                .collect();
        }

        // Fallback: scan all TwinCAT source files directly in folder
        let mut files = Vec::new();
        collect_files_by_ext(root_dir, SUPPORTED_EXTS, &mut files, 0);
        files.sort_by_key(|a| normalize_path_key(a));

        let root_objects: Vec<PlcSymbolIr> = files
            .par_iter()
            .flat_map(|f| self.parse_file(f))
            .collect();

        if root_objects.is_empty() {
            return Vec::new();
        }

        let name = root_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("TwinCAT")
            .to_string();

        vec![PlcProjectIr {
            name,
            project_path: normalize_path(root_dir),
            root_dir: normalize_path(root_dir),
            root_objects,
        }]
    }

    pub fn load_plcproj(&self, plcproj_path: &Path) -> PlcProjectIr {
        let norm_proj = normalize_path(plcproj_path);
        let base_dir = norm_proj
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| norm_proj.clone());
        let name = norm_proj
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("PlcProject")
            .to_string();

        let mut compiled_files: BTreeMap<String, (PathBuf, bool)> = BTreeMap::new();

        if let Some(xml) = read_file_text_lossy(&norm_proj) {
            if let Ok(doc) = Document::parse(&xml) {
                for node in doc.descendants() {
                    if !node.is_element() || !node.tag_name().name().eq_ignore_ascii_case("Compile")
                    {
                        continue;
                    }
                    if let Some(include) = node.attribute("Include") {
                        let trimmed = include.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let joined = base_dir.join(trimmed.replace('\\', "/"));
                        let full = normalize_path(&joined);
                        if full.is_file() && Self::is_supported_source_file(&full) {
                            compiled_files.insert(normalize_path_key(&full), (full, true));
                        }
                    }
                }
            }
        }

        if base_dir.is_dir() {
            let mut scanned = Vec::new();
            collect_source_files_avoiding_nested_plcprojs(
                &base_dir,
                SUPPORTED_EXTS,
                &mut scanned,
                0,
            );
            for f in scanned {
                let full = normalize_path(&f);
                compiled_files
                    .entry(normalize_path_key(&full))
                    .or_insert((full, false));
            }
        }

        let file_list: Vec<(PathBuf, bool)> = compiled_files.into_values().collect();
        let root_objects: Vec<PlcSymbolIr> = file_list
            .par_iter()
            .flat_map(|(f, is_explicit)| {
                let mut parsed = self.parse_file(f);
                for sym in &mut parsed {
                    set_explicit_compile_recursive(sym, *is_explicit);
                }
                parsed
            })
            .collect();

        PlcProjectIr {
            name,
            project_path: norm_proj,
            root_dir: base_dir,
            root_objects,
        }
    }
}

impl Default for Tc3XmlAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl SourceAdapter for Tc3XmlAdapter {
    fn supported_extensions(&self) -> &'static [&'static str] {
        SUPPORTED_EXTS
    }

    fn load_projects(&self, path: &Path) -> Vec<PlcProjectIr> {
        let norm = normalize_path(path);
        if norm.is_file() {
            let ext = norm
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ext == "plcproj" {
                return vec![self.load_plcproj(&norm)];
            }
            if ext == "sln" {
                let mut plcprojs = BTreeMap::new();
                resolve_plcprojs_from_sln(&norm, &mut plcprojs);
                if !plcprojs.is_empty() {
                    return plcprojs
                        .into_values()
                        .map(|p| self.load_plcproj(&p))
                        .collect();
                }
                if let Some(dir) = norm.parent() {
                    return self.load_from_directory(dir);
                }
                return Vec::new();
            }
            if ext == "tsproj" {
                let mut plcprojs = BTreeMap::new();
                resolve_plcprojs_from_tsproj(&norm, &mut plcprojs);
                if !plcprojs.is_empty() {
                    return plcprojs
                        .into_values()
                        .map(|p| self.load_plcproj(&p))
                        .collect();
                }
                if let Some(dir) = norm.parent() {
                    return self.load_from_directory(dir);
                }
                return Vec::new();
            }
            if Self::is_supported_source_file(&norm) {
                let objects = self.parse_file(&norm);
                let name = norm
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("File")
                    .to_string();
                let root_dir = norm
                    .parent()
                    .map(|p| p.to_path_buf())
                    .unwrap_or_else(|| norm.clone());
                return vec![PlcProjectIr {
                    name,
                    project_path: norm,
                    root_dir,
                    root_objects: objects,
                }];
            }
            return Vec::new();
        }

        if norm.is_dir() {
            return self.load_from_directory(&norm);
        }

        Vec::new()
    }

    fn parse_file(&self, file_path: &Path) -> Vec<PlcSymbolIr> {
        let norm = normalize_path(file_path);
        let Some(xml) = read_file_text_lossy(&norm) else {
            return Vec::new();
        };
        match parse_xml_content(&xml, &norm) {
            Some(sym) => vec![sym],
            None => Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct TextBlock {
    text: String,
    start_line: usize,
    start_col: usize,
    line_mappings: Option<Vec<LineMapping>>,
}

impl TextBlock {
    fn empty() -> Self {
        Self {
            text: String::new(),
            start_line: 0,
            start_col: 0,
            line_mappings: None,
        }
    }
}

pub fn parse_xml_content(xml_content: &str, file_path: &Path) -> Option<PlcSymbolIr> {
    if xml_content.trim().is_empty() {
        return None;
    }

    let doc = Document::parse(xml_content).ok()?;
    let root = doc.root_element();

    let entity_elem = if root.tag_name().name().eq_ignore_ascii_case("TcPlcObject") {
        root.children().find(|n| n.is_element())?
    } else {
        root
    };

    let file_uri = path_to_file_uri(file_path);
    let tag = entity_elem.tag_name().name();
    let fallback_name = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Unnamed");
    let name = entity_elem
        .attribute("Name")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback_name)
        .to_string();

    if tag.eq_ignore_ascii_case("POU") {
        Some(parse_pou(xml_content, entity_elem, &name, file_path, &file_uri))
    } else if tag.eq_ignore_ascii_case("Itf") {
        Some(parse_interface(
            xml_content,
            entity_elem,
            &name,
            file_path,
            &file_uri,
        ))
    } else if tag.eq_ignore_ascii_case("DUT") {
        Some(parse_dut(xml_content, entity_elem, &name, file_path, &file_uri))
    } else if tag.eq_ignore_ascii_case("GVL") {
        Some(parse_gvl(xml_content, entity_elem, &name, file_path, &file_uri))
    } else {
        None
    }
}

fn parse_pou(
    xml: &str,
    pou_elem: Node<'_, '_>,
    name: &str,
    file_path: &Path,
    file_uri: &str,
) -> PlcSymbolIr {
    let decl = extract_child_text_block(xml, pou_elem, "Declaration");
    let (impl_lang, impl_block) = extract_implementation(xml, pou_elem);
    let kind = detect_pou_kind(&decl.text);

    let mut obj = build_plc_symbol(
        name,
        name,
        kind,
        file_path,
        file_uri,
        None,
        decl,
        impl_block,
        &impl_lang,
        element_line_range(xml, pou_elem),
    );

    for child in pou_elem.children().filter(|n| n.is_element()) {
        let child_tag = child.tag_name().name();
        let child_name = match child.attribute("Name") {
            Some(n) if !n.trim().is_empty() => n.trim(),
            _ => continue,
        };

        if child_tag.eq_ignore_ascii_case("Method") {
            let m_decl = extract_child_text_block(xml, child, "Declaration");
            let (m_lang, m_impl) = extract_implementation(xml, child);
            let m_uri = format!("{}#{}", file_uri, encode_uri_component(child_name));
            obj.members.push(build_plc_symbol(
                child_name,
                &format!("{}.{}", name, child_name),
                PlcObjectKind::Method,
                file_path,
                &m_uri,
                Some(name),
                m_decl,
                m_impl,
                &m_lang,
                element_line_range(xml, child),
            ));
        } else if child_tag.eq_ignore_ascii_case("Property") {
            let p_decl = extract_child_text_block(xml, child, "Declaration");
            let get_elem = child
                .children()
                .find(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("Get"));
            let set_elem = child
                .children()
                .find(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("Set"));

            let prop_range = element_line_range(xml, child);
            let (summary_text, summary_mappings) = build_property_summary(xml, get_elem, set_elem);
            let prop_impl = TextBlock {
                text: summary_text,
                start_line: prop_range.start_line,
                start_col: 0,
                line_mappings: Some(summary_mappings),
            };

            let prop_qname = format!("{}.{}", name, child_name);
            let prop_uri = format!("{}#{}", file_uri, encode_uri_component(child_name));
            let mut prop_obj = build_plc_symbol(
                child_name,
                &prop_qname,
                PlcObjectKind::Property,
                file_path,
                &prop_uri,
                Some(name),
                p_decl.clone(),
                prop_impl,
                "ST",
                prop_range,
            );

            if let Some(g) = get_elem {
                let g_range = element_line_range(xml, g);
                let g_decl = extract_child_text_block(xml, g, "Declaration");
                let g_decl_final = if g_decl.text.is_empty() {
                    TextBlock {
                        text: p_decl.text.clone(),
                        start_line: g_range.start_line,
                        start_col: 0,
                        line_mappings: None,
                    }
                } else {
                    g_decl
                };
                let (g_lang, g_impl) = extract_implementation(xml, g);
                let g_uri = format!(
                    "{}#{}",
                    file_uri,
                    encode_uri_component(&format!("{}.Get", child_name))
                );
                prop_obj.members.push(build_plc_symbol(
                    "Get",
                    &format!("{}.Get", prop_qname),
                    PlcObjectKind::PropertyGet,
                    file_path,
                    &g_uri,
                    Some(&prop_qname),
                    g_decl_final,
                    g_impl,
                    &g_lang,
                    g_range,
                ));
            }

            if let Some(s) = set_elem {
                let s_range = element_line_range(xml, s);
                let s_decl = extract_child_text_block(xml, s, "Declaration");
                let s_decl_final = if s_decl.text.is_empty() {
                    TextBlock {
                        text: p_decl.text.clone(),
                        start_line: s_range.start_line,
                        start_col: 0,
                        line_mappings: None,
                    }
                } else {
                    s_decl
                };
                let (s_lang, s_impl) = extract_implementation(xml, s);
                let s_uri = format!(
                    "{}#{}",
                    file_uri,
                    encode_uri_component(&format!("{}.Set", child_name))
                );
                prop_obj.members.push(build_plc_symbol(
                    "Set",
                    &format!("{}.Set", prop_qname),
                    PlcObjectKind::PropertySet,
                    file_path,
                    &s_uri,
                    Some(&prop_qname),
                    s_decl_final,
                    s_impl,
                    &s_lang,
                    s_range,
                ));
            }

            obj.members.push(prop_obj);
        } else if child_tag.eq_ignore_ascii_case("Action") {
            let (a_lang, a_impl) = extract_implementation(xml, child);
            let a_range = element_line_range(xml, child);
            let a_decl = TextBlock {
                text: format!("ACTION {}", child_name),
                start_line: a_range.start_line,
                start_col: 0,
                line_mappings: None,
            };
            let a_uri = format!("{}#{}", file_uri, encode_uri_component(child_name));
            obj.members.push(build_plc_symbol(
                child_name,
                &format!("{}.{}", name, child_name),
                PlcObjectKind::Action,
                file_path,
                &a_uri,
                Some(name),
                a_decl,
                a_impl,
                &a_lang,
                a_range,
            ));
        } else if child_tag.eq_ignore_ascii_case("Transition") {
            let (t_lang, t_impl) = extract_implementation(xml, child);
            let t_range = element_line_range(xml, child);
            let t_decl = TextBlock {
                text: format!("TRANSITION {}", child_name),
                start_line: t_range.start_line,
                start_col: 0,
                line_mappings: None,
            };
            let t_uri = format!("{}#{}", file_uri, encode_uri_component(child_name));
            obj.members.push(build_plc_symbol(
                child_name,
                &format!("{}.{}", name, child_name),
                PlcObjectKind::Transition,
                file_path,
                &t_uri,
                Some(name),
                t_decl,
                t_impl,
                &t_lang,
                t_range,
            ));
        }
    }

    obj
}

fn build_property_summary(
    xml: &str,
    get_elem: Option<Node<'_, '_>>,
    set_elem: Option<Node<'_, '_>>,
) -> (String, Vec<LineMapping>) {
    let mut parts = Vec::new();
    let mut line_mappings = Vec::new();

    if let Some(g) = get_elem {
        let g_range = element_line_range(xml, g);
        let (_, g_impl) = extract_implementation(xml, g);
        parts.push("// --- GET ---".to_string());
        line_mappings.push(LineMapping {
            physical_line: g_range.start_line,
            physical_col_offset: 0,
        });
        if !g_impl.text.is_empty() {
            for (idx, line) in split_lines(&g_impl.text).iter().enumerate() {
                parts.push((*line).to_string());
                line_mappings.push(LineMapping {
                    physical_line: g_impl.start_line + idx,
                    physical_col_offset: if idx == 0 { g_impl.start_col } else { 0 },
                });
            }
        }
    }

    if let Some(s) = set_elem {
        let s_range = element_line_range(xml, s);
        let (_, s_impl) = extract_implementation(xml, s);
        parts.push("// --- SET ---".to_string());
        line_mappings.push(LineMapping {
            physical_line: s_range.start_line,
            physical_col_offset: 0,
        });
        if !s_impl.text.is_empty() {
            for (idx, line) in split_lines(&s_impl.text).iter().enumerate() {
                parts.push((*line).to_string());
                line_mappings.push(LineMapping {
                    physical_line: s_impl.start_line + idx,
                    physical_col_offset: if idx == 0 { s_impl.start_col } else { 0 },
                });
            }
        }
    }

    (parts.join("\n"), line_mappings)
}

fn parse_interface(
    xml: &str,
    itf_elem: Node<'_, '_>,
    name: &str,
    file_path: &Path,
    file_uri: &str,
) -> PlcSymbolIr {
    let decl = extract_child_text_block(xml, itf_elem, "Declaration");
    let mut obj = build_plc_symbol(
        name,
        name,
        PlcObjectKind::Interface,
        file_path,
        file_uri,
        None,
        decl,
        TextBlock::empty(),
        "ST",
        element_line_range(xml, itf_elem),
    );

    for child in itf_elem.children().filter(|n| n.is_element()) {
        let child_tag = child.tag_name().name();
        let child_name = match child.attribute("Name") {
            Some(n) if !n.trim().is_empty() => n.trim(),
            _ => continue,
        };

        if child_tag.eq_ignore_ascii_case("Method") {
            let m_decl = extract_child_text_block(xml, child, "Declaration");
            let m_uri = format!("{}#{}", file_uri, encode_uri_component(child_name));
            obj.members.push(build_plc_symbol(
                child_name,
                &format!("{}.{}", name, child_name),
                PlcObjectKind::Method,
                file_path,
                &m_uri,
                Some(name),
                m_decl,
                TextBlock::empty(),
                "ST",
                element_line_range(xml, child),
            ));
        } else if child_tag.eq_ignore_ascii_case("Property") {
            let p_decl = extract_child_text_block(xml, child, "Declaration");
            let p_uri = format!("{}#{}", file_uri, encode_uri_component(child_name));
            obj.members.push(build_plc_symbol(
                child_name,
                &format!("{}.{}", name, child_name),
                PlcObjectKind::Property,
                file_path,
                &p_uri,
                Some(name),
                p_decl,
                TextBlock::empty(),
                "ST",
                element_line_range(xml, child),
            ));
        }
    }

    obj
}

fn parse_dut(
    xml: &str,
    dut_elem: Node<'_, '_>,
    name: &str,
    file_path: &Path,
    file_uri: &str,
) -> PlcSymbolIr {
    let decl = extract_child_text_block(xml, dut_elem, "Declaration");
    let kind = detect_dut_kind(&decl.text);
    build_plc_symbol(
        name,
        name,
        kind,
        file_path,
        file_uri,
        None,
        decl,
        TextBlock::empty(),
        "ST",
        element_line_range(xml, dut_elem),
    )
}

fn parse_gvl(
    xml: &str,
    gvl_elem: Node<'_, '_>,
    name: &str,
    file_path: &Path,
    file_uri: &str,
) -> PlcSymbolIr {
    let decl = extract_child_text_block(xml, gvl_elem, "Declaration");
    build_plc_symbol(
        name,
        name,
        PlcObjectKind::Gvl,
        file_path,
        file_uri,
        None,
        decl,
        TextBlock::empty(),
        "ST",
        element_line_range(xml, gvl_elem),
    )
}

#[allow(clippy::too_many_arguments)]
fn build_plc_symbol(
    name: &str,
    qualified_name: &str,
    kind: PlcObjectKind,
    file_path: &Path,
    uri: &str,
    parent_qualified_name: Option<&str>,
    decl_block: TextBlock,
    mut impl_block: TextBlock,
    implementation_language: &str,
    line_range: LineRange,
) -> PlcSymbolIr {
    let decl = decl_block.text;
    if !implementation_language.eq_ignore_ascii_case("ST") && impl_block.text.trim().is_empty() {
        impl_block.text = format!(
            "(* Graphical implementation ({}) *)",
            implementation_language
        );
    }
    let impl_text = impl_block.text;

    let decl_lines = split_lines(&decl);
    let header_end_line = find_header_end_line(&decl);
    let header_end_char = decl_lines
        .get(header_end_line)
        .map(|l| l.encode_utf16().count())
        .unwrap_or(0);

    let decl_start = 0usize;
    let decl_end = decl_lines.len().saturating_sub(1);

    let (virtual_text, impl_start, impl_end) = if !impl_text.is_empty() {
        let vt = if decl.is_empty() {
            impl_text.clone()
        } else {
            format!("{}\n{}", decl, impl_text)
        };
        let i_start = if decl.is_empty() {
            0
        } else {
            decl_lines.len()
        };
        let i_end = split_lines(&vt).len().saturating_sub(1);
        (vt, i_start, i_end)
    } else {
        (decl.clone(), decl_lines.len(), decl_end)
    };

    // Build LineMap mapping every virtual line to its 0-based physical XML (line, col_offset)
    let mut mappings = Vec::new();
    if !decl.is_empty() {
        for idx in 0..decl_lines.len() {
            mappings.push(LineMapping {
                physical_line: decl_block.start_line + idx,
                physical_col_offset: if idx == 0 { decl_block.start_col } else { 0 },
            });
        }
    }
    if !impl_text.is_empty() {
        let impl_lines = split_lines(&impl_text);
        if let Some(custom_mappings) = impl_block
            .line_mappings
            .filter(|m| m.len() == impl_lines.len())
        {
            mappings.extend(custom_mappings);
        } else {
            for idx in 0..impl_lines.len() {
                mappings.push(LineMapping {
                    physical_line: impl_block.start_line + idx,
                    physical_col_offset: if idx == 0 { impl_block.start_col } else { 0 },
                });
            }
        }
    }

    let mut sym = PlcSymbolIr {
        name: name.to_string(),
        qualified_name: qualified_name.to_string(),
        kind,
        file_path: normalize_path(file_path),
        uri: uri.to_string(),
        line_range,
        parent_qualified_name: parent_qualified_name.map(|s| s.to_string()),
        extends_type: None,
        extends_types: Vec::new(),
        implements_types: Vec::new(),
        is_explicit_compile: true,
        pragmas: Vec::new(),
        declaration_text: decl,
        implementation_text: impl_text,
        virtual_text,
        line_map: LineMap {
            virtual_to_physical: mappings,
        },
        header_end_line,
        header_end_char,
        declaration_start_line: decl_start,
        declaration_end_line: decl_end,
        implementation_start_line: impl_start,
        implementation_end_line: impl_end,
        var_ranges: Vec::new(),
        variables: Vec::new(),
        declaration_chains: Vec::new(),
        implementation_chains: Vec::new(),
        members: Vec::new(),
        git_status: crate::adapters::GitChangeKind::None,
    };

    analyze_symbol(&mut sym);
    sym
}

fn find_header_end_line(declaration: &str) -> usize {
    if declaration.is_empty() {
        return 0;
    }

    let tokens = tokenize(declaration);
    let mut last_header_line: Option<usize> = None;
    let mut in_type_decl = false;
    let mut saw_type_colon = false;

    for tok in &tokens {
        if matches!(tok.kind, StTokenKind::Comment | StTokenKind::Pragma) {
            continue;
        }
        if tok.kind == StTokenKind::Keyword {
            if tok.text.eq_ignore_ascii_case("TYPE") {
                in_type_decl = true;
                saw_type_colon = false;
            } else if is_var_section_keyword(&tok.text)
                || tok.text.eq_ignore_ascii_case("STRUCT")
                || tok.text.eq_ignore_ascii_case("UNION")
            {
                return tok.start_line.saturating_sub(1);
            }
        } else if in_type_decl && !saw_type_colon && tok.kind == StTokenKind::Colon {
            saw_type_colon = true;
        } else if saw_type_colon && tok.kind == StTokenKind::LParen {
            return tok.start_line.saturating_sub(1);
        } else if saw_type_colon {
            saw_type_colon = false;
        }
        last_header_line = Some(tok.end_line);
    }

    last_header_line.unwrap_or(0)
}

fn extract_implementation(xml: &str, parent: Node<'_, '_>) -> (String, TextBlock) {
    let impl_elem = match parent
        .children()
        .find(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("Implementation"))
    {
        Some(e) => e,
        None => return ("ST".to_string(), TextBlock::empty()),
    };

    if let Some(st_elem) = impl_elem
        .children()
        .find(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("ST"))
    {
        return ("ST".to_string(), extract_element_text_block(xml, st_elem));
    }

    if let Some(first_child) = impl_elem.children().find(|n| n.is_element()) {
        let range = element_line_range(xml, first_child);
        return (
            first_child.tag_name().name().to_string(),
            TextBlock {
                text: String::new(),
                start_line: range.start_line,
                start_col: 0,
                line_mappings: None,
            },
        );
    }

    ("ST".to_string(), TextBlock::empty())
}

fn extract_child_text_block(xml: &str, parent: Node<'_, '_>, child_name: &str) -> TextBlock {
    match parent
        .children()
        .find(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case(child_name))
    {
        Some(elem) => extract_element_text_block(xml, elem),
        None => TextBlock::empty(),
    }
}

fn extract_element_text_block(xml: &str, elem: Node<'_, '_>) -> TextBlock {
    if let Some(elem_raw) = xml.get(elem.range()) {
        if let (Some(open_end), Some(close_start)) = (elem_raw.find('>'), elem_raw.rfind("</")) {
            let open_tag = &elem_raw[..=open_end];
            if close_start > open_end && !open_tag.ends_with("/>") {
                let inner_raw = &elem_raw[open_end + 1..close_start];
                if let (Some(cdata_rel), Some(cdata_end)) =
                    (inner_raw.find("<![CDATA["), inner_raw.rfind("]]>"))
                {
                    let before = &inner_raw[..cdata_rel];
                    let after = &inner_raw[cdata_end + 3..];
                    if cdata_end >= cdata_rel + 9
                        && before.trim().is_empty()
                        && after.trim().is_empty()
                        && !inner_raw[cdata_rel + 9..cdata_end].contains("<![CDATA[")
                    {
                        let content_start = elem.range().start + open_end + 1 + cdata_rel + 9;
                        let (start_line, start_col) = byte_offset_to_line_col(xml, content_start);
                        return TextBlock {
                            text: normalize_text(&inner_raw[cdata_rel + 9..cdata_end]),
                            start_line,
                            start_col,
                            line_mappings: None,
                        };
                    }
                }
            }
        }
    }

    let mut text = String::new();
    let mut first_byte: Option<usize> = None;

    for child in elem.children() {
        if !child.is_text() {
            continue;
        }
        let Some(t) = child.text() else {
            continue;
        };
        if first_byte.is_none() {
            if t.trim().is_empty() {
                continue;
            }
            let range = child.range();
            let raw_slice = xml.get(range.clone()).unwrap_or("");
            first_byte = Some(if let Some(cdata_idx) = raw_slice.find("<![CDATA[") {
                range.start + cdata_idx + 9
            } else {
                range.start
            });
        }
        text.push_str(t);
    }

    let (start_line, start_col) = match first_byte {
        Some(byte_idx) => byte_offset_to_line_col(xml, byte_idx),
        None => {
            let lr = element_line_range(xml, elem);
            (lr.start_line, 0)
        }
    };

    TextBlock {
        text: normalize_text(&text),
        start_line,
        start_col,
        line_mappings: None,
    }
}

fn element_line_range(xml: &str, elem: Node<'_, '_>) -> LineRange {
    let r = elem.range();
    let (start_line, _) = byte_offset_to_line_col(xml, r.start);
    let (end_line, _) = byte_offset_to_line_col(xml, r.end.saturating_sub(1).max(r.start));
    LineRange {
        start_line,
        end_line,
    }
}

fn byte_offset_to_line_col(text: &str, byte_offset: usize) -> (usize, usize) {
    let clamped = byte_offset.min(text.len());
    let prefix = &text[..clamped];
    let line = prefix.bytes().filter(|&b| b == b'\n').count();
    let line_start = prefix.rfind('\n').map(|i| i + 1).unwrap_or(0);
    let col = prefix[line_start..]
        .trim_end_matches('\r')
        .encode_utf16()
        .count();
    (line, col)
}

fn detect_pou_kind(declaration: &str) -> PlcObjectKind {
    for tok in tokenize(declaration) {
        if matches!(tok.kind, StTokenKind::Comment | StTokenKind::Pragma) {
            continue;
        }
        if tok.kind == StTokenKind::Keyword {
            if tok.text.eq_ignore_ascii_case("FUNCTION_BLOCK") {
                return PlcObjectKind::FunctionBlock;
            }
            if tok.text.eq_ignore_ascii_case("PROGRAM") {
                return PlcObjectKind::Program;
            }
            if tok.text.eq_ignore_ascii_case("FUNCTION") {
                return PlcObjectKind::Function;
            }
            if tok.text.eq_ignore_ascii_case("INTERFACE") {
                return PlcObjectKind::Interface;
            }
        }
    }
    PlcObjectKind::FunctionBlock
}

fn detect_dut_kind(declaration: &str) -> PlcObjectKind {
    let mut saw_type = false;
    let mut saw_colon = false;
    for tok in tokenize(declaration) {
        if matches!(tok.kind, StTokenKind::Comment | StTokenKind::Pragma) {
            continue;
        }
        if !saw_type {
            if tok.kind == StTokenKind::Keyword && tok.text.eq_ignore_ascii_case("TYPE") {
                saw_type = true;
            }
            continue;
        }
        if !saw_colon {
            if tok.kind == StTokenKind::Colon {
                saw_colon = true;
            }
            continue;
        }
        if tok.kind == StTokenKind::Keyword && tok.text.eq_ignore_ascii_case("STRUCT") {
            return PlcObjectKind::Struct;
        }
        if tok.kind == StTokenKind::Keyword && tok.text.eq_ignore_ascii_case("UNION") {
            return PlcObjectKind::Union;
        }
        if tok.kind == StTokenKind::LParen {
            return PlcObjectKind::Enum;
        }
        return PlcObjectKind::Alias;
    }
    PlcObjectKind::Alias
}

pub fn normalize_text(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_end_matches('\n')
        .to_string()
}

pub fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        Vec::new()
    } else {
        text.split('\n').collect()
    }
}

fn read_file_text_lossy(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let u16s: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return Some(String::from_utf16_lossy(&u16s));
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let u16s: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return Some(String::from_utf16_lossy(&u16s));
    }
    let text = String::from_utf8_lossy(&bytes);
    Some(text.strip_prefix('\u{FEFF}').unwrap_or(&text).to_string())
}

fn is_ignored_dir_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "node_modules"
            | "target"
            | "packages"
            | "_boot"
            | "_compileinfo"
            | "_libraries"
            | ".git"
            | ".vs"
            | "bin"
            | "obj"
    )
}

fn dir_contains_plcproj(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() {
            if let Some(ext) = entry.path().extension().and_then(|e| e.to_str()) {
                if ext.eq_ignore_ascii_case("plcproj") {
                    return true;
                }
            }
        }
    }
    false
}

fn collect_source_files_avoiding_nested_plcprojs(
    dir: &Path,
    exts: &[&str],
    out: &mut Vec<PathBuf>,
    depth: usize,
) {
    if depth > MAX_SCAN_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let p = entry.path();
        if ft.is_dir() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_ignored_dir_name(&name) || dir_contains_plcproj(&p) {
                continue;
            }
            collect_source_files_avoiding_nested_plcprojs(&p, exts, out, depth + 1);
        } else if ft.is_file() {
            if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                if exts.iter().any(|allowed| ext.eq_ignore_ascii_case(allowed)) {
                    out.push(p);
                }
            }
        }
    }
}

fn collect_files_by_ext(dir: &Path, exts: &[&str], out: &mut Vec<PathBuf>, depth: usize) {
    if depth > MAX_SCAN_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let p = entry.path();
        if ft.is_dir() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_ignored_dir_name(&name) {
                continue;
            }
            collect_files_by_ext(&p, exts, out, depth + 1);
        } else if ft.is_file() {
            if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                if exts.iter().any(|allowed| ext.eq_ignore_ascii_case(allowed)) {
                    out.push(p);
                }
            }
        }
    }
}

fn set_explicit_compile_recursive(sym: &mut PlcSymbolIr, is_explicit: bool) {
    sym.is_explicit_compile = is_explicit;
    for m in &mut sym.members {
        set_explicit_compile_recursive(m, is_explicit);
    }
}

fn has_ext_ci(path: &Path, expected: &str) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(expected))
        .unwrap_or(false)
}

fn extract_sln_project_path(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if !trimmed.starts_with("Project(") {
        return None;
    }
    // Format: Project("{TYPE-GUID}") = "Name", "rel\path.tsproj", "{GUID}"
    let rel = trimmed.split('"').nth(5)?.trim();
    if rel.is_empty() {
        None
    } else {
        Some(rel)
    }
}

fn resolve_plcprojs_from_sln(sln_path: &Path, out: &mut BTreeMap<String, PathBuf>) {
    let Some(sln_dir) = sln_path.parent() else {
        return;
    };
    let Some(text) = read_file_text_lossy(sln_path) else {
        return;
    };
    for line in text.lines() {
        let Some(rel) = extract_sln_project_path(line) else {
            continue;
        };
        let candidate = normalize_path(&sln_dir.join(rel.replace('\\', "/")));
        if !candidate.is_file() {
            continue;
        }
        if has_ext_ci(&candidate, "plcproj") {
            out.insert(normalize_path_key(&candidate), candidate);
        } else if has_ext_ci(&candidate, "tsproj") {
            resolve_plcprojs_from_tsproj(&candidate, out);
        }
    }
}

fn resolve_plcprojs_from_tsproj(tsproj_path: &Path, out: &mut BTreeMap<String, PathBuf>) {
    let Some(tsproj_dir) = tsproj_path.parent() else {
        return;
    };
    let Some(xml) = read_file_text_lossy(tsproj_path) else {
        return;
    };
    let Ok(doc) = Document::parse(&xml) else {
        return;
    };

    let mut visited_xti = HashSet::new();
    let plc_nodes: Vec<Node<'_, '_>> = doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("Plc"))
        .collect();

    let scopes: Vec<Node<'_, '_>> = if plc_nodes.is_empty() {
        vec![doc.root_element()]
    } else {
        plc_nodes
    };

    for scope in scopes {
        for node in scope.descendants().filter(|n| n.is_element()) {
            for attr_name in ["PrjFilePath", "File"] {
                let Some(val) = node.attribute(attr_name).map(str::trim) else {
                    continue;
                };
                if val.is_empty() {
                    continue;
                }
                let rel = val.replace('\\', "/");
                let direct = normalize_path(&tsproj_dir.join(&rel));
                if has_ext_ci(&direct, "plcproj") && direct.is_file() {
                    out.insert(normalize_path_key(&direct), direct);
                } else if has_ext_ci(&direct, "xti") && attr_name.eq_ignore_ascii_case("File") {
                    let xti_path = if direct.is_file() {
                        Some(direct)
                    } else {
                        let under_plc_cfg = normalize_path(
                            &tsproj_dir.join("_Config").join("PLC").join(&rel),
                        );
                        under_plc_cfg.is_file().then_some(under_plc_cfg)
                    };
                    if let Some(xti) = xti_path {
                        resolve_plcprojs_from_xti(&xti, tsproj_dir, &mut visited_xti, out, 0);
                    }
                }
            }
        }
    }
}

fn resolve_plcprojs_from_xti(
    xti_path: &Path,
    tsproj_dir: &Path,
    visited_xti: &mut HashSet<String>,
    out: &mut BTreeMap<String, PathBuf>,
    depth: usize,
) {
    if depth > MAX_XTI_DEPTH {
        return;
    }
    let key = normalize_path_key(xti_path);
    if !visited_xti.insert(key) {
        return;
    }
    let Some(xti_dir) = xti_path.parent() else {
        return;
    };
    let Some(xml) = read_file_text_lossy(xti_path) else {
        return;
    };
    let Ok(doc) = Document::parse(&xml) else {
        return;
    };

    for node in doc.descendants().filter(|n| n.is_element()) {
        for attr_name in ["PrjFilePath", "File"] {
            let Some(val) = node.attribute(attr_name).map(str::trim) else {
                continue;
            };
            if val.is_empty() {
                continue;
            }
            let rel = val.replace('\\', "/");
            let from_xti = normalize_path(&xti_dir.join(&rel));
            let candidate = if from_xti.is_file() {
                Some(from_xti)
            } else {
                let from_tsproj = normalize_path(&tsproj_dir.join(&rel));
                from_tsproj.is_file().then_some(from_tsproj)
            };
            let Some(resolved) = candidate else {
                continue;
            };
            if has_ext_ci(&resolved, "plcproj") {
                out.insert(normalize_path_key(&resolved), resolved);
            } else if has_ext_ci(&resolved, "xti") && attr_name.eq_ignore_ascii_case("File") {
                resolve_plcprojs_from_xti(&resolved, tsproj_dir, visited_xti, out, depth + 1);
            }
        }
    }
}
