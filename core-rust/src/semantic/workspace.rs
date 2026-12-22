use crate::adapters::tc3_xml::{split_lines, Tc3XmlAdapter};
use crate::adapters::{
    file_uri_to_path, normalize_path, normalize_path_key, path_to_file_uri, strip_fragment,
    GitChangeKind, PlcObjectKind, PlcProjectIr, PlcSymbolIr, PlcVariable, SourceAdapter,
};
use crate::git::get_changed_files;
use crate::semantic::models::{
    AutoExpandEdgeDto, AutoExpandGraphDto, EdgeOccurrenceDto, GvlAccessRecord,
    LoadWorkspaceResultDto, OpenWindowLinkDto, OutlineAttributeDto, OutlineFileDto,
    OutlinePartDto, OutlineSymbolDto, OutlineTextPartBodyDto, ReferenceMatchDto, SourcePosition,
    WorkspaceObjectSummaryDto,
};
use crate::st::lexer::{tokenize, StTokenKind};
use crate::st::parser::{find_dotted_chain_at, DottedChainMatch};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub enum ResolveDefinitionOutcome {
    Found(Vec<OutlineSymbolDto>),
    SelfReference,
    NotFound,
}

#[derive(Debug, Clone)]
pub enum ResolveParentOutcome {
    Symbol(Box<OutlineSymbolDto>),
    Overview(OutlineFileDto),
    NotFound,
}

pub(crate) enum ResolvedChainStep<'a> {
    SelfRef(&'a PlcSymbolIr),
    SuperRef(&'a PlcSymbolIr),
    SuperUnresolved,
    Variable {
        var_decl: &'a PlcVariable,
        owner: &'a PlcSymbolIr,
        type_target: Option<&'a PlcSymbolIr>,
    },
    Member(&'a PlcSymbolIr),
    DirectSymbol(&'a PlcSymbolIr),
    UnqualifiedGlobal {
        gvl_owner: &'a PlcSymbolIr,
        var_decl: Option<&'a PlcVariable>,
        type_target: Option<&'a PlcSymbolIr>,
    },
    EnumLiteral(&'a PlcSymbolIr),
    Field {
        container: &'a PlcSymbolIr,
        var_decl: &'a PlcVariable,
        owner: &'a PlcSymbolIr,
        type_target: Option<&'a PlcSymbolIr>,
    },
}

impl<'a> ResolvedChainStep<'a> {
    fn next_type(&self) -> Option<&'a PlcSymbolIr> {
        match self {
            Self::SelfRef(s)
            | Self::SuperRef(s)
            | Self::Member(s)
            | Self::DirectSymbol(s)
            | Self::EnumLiteral(s) => Some(s),
            Self::SuperUnresolved => None,
            Self::Variable { type_target, .. } | Self::Field { type_target, .. } => *type_target,
            Self::UnqualifiedGlobal {
                gvl_owner,
                type_target,
                ..
            } => type_target.or(Some(gvl_owner)),
        }
    }

    fn as_symbol_target(&self) -> Option<&'a PlcSymbolIr> {
        match self {
            Self::SelfRef(s)
            | Self::SuperRef(s)
            | Self::Member(s)
            | Self::DirectSymbol(s)
            | Self::EnumLiteral(s) => Some(s),
            Self::SuperUnresolved => None,
            Self::Variable { type_target, .. } => *type_target,
            Self::UnqualifiedGlobal {
                gvl_owner,
                type_target,
                ..
            } => Some(type_target.unwrap_or(gvl_owner)),
            Self::Field {
                container,
                type_target,
                ..
            } => Some(type_target.unwrap_or(container)),
        }
    }
}

struct ResolvedDependency<'a> {
    target: &'a PlcSymbolIr,
    label: String,
    edge_kind: String,
    role: &'static str,
    anchor_range: Option<[SourcePosition; 2]>,
}

enum ReferenceTarget<'a> {
    Symbol(&'a PlcSymbolIr),
    Variable {
        var_name: String,
        owner: &'a PlcSymbolIr,
        decl_range: Option<[SourcePosition; 2]>,
    },
}

pub struct Workspace {
    adapter: Box<dyn SourceAdapter>,
    projects: Vec<PlcProjectIr>,
    last_loaded_path: Option<PathBuf>,
    symbols: Vec<PlcSymbolIr>,
    by_uri: HashMap<String, usize>,
    by_qualified_name: HashMap<String, usize>,
    by_file_path: HashMap<String, Vec<usize>>,
    unqualified_globals: HashMap<String, usize>,
    enum_constants: HashMap<String, usize>,
    #[cfg(test)]
    pub(crate) git_refresh_count: usize,
}

impl Workspace {
    pub fn new() -> Self {
        Self::with_adapter(Box::new(Tc3XmlAdapter::new()))
    }

    pub fn with_adapter(adapter: Box<dyn SourceAdapter>) -> Self {
        Self {
            adapter,
            projects: Vec::new(),
            last_loaded_path: None,
            symbols: Vec::new(),
            by_uri: HashMap::new(),
            by_qualified_name: HashMap::new(),
            by_file_path: HashMap::new(),
            unqualified_globals: HashMap::new(),
            enum_constants: HashMap::new(),
            #[cfg(test)]
            git_refresh_count: 0,
        }
    }

    pub fn last_loaded_path(&self) -> Option<&Path> {
        self.last_loaded_path.as_deref()
    }

    pub fn supported_extensions(&self) -> &'static [&'static str] {
        self.adapter.supported_extensions()
    }

    pub fn watch_roots(&self) -> Vec<PathBuf> {
        let mut seen = HashSet::new();
        let mut roots = Vec::new();
        for p in &self.projects {
            let key = normalize_path_key(&p.root_dir);
            if seen.insert(key) && p.root_dir.exists() {
                roots.push(p.root_dir.clone());
            }
        }
        if roots.is_empty() {
            if let Some(last) = &self.last_loaded_path {
                let dir = if last.is_file() {
                    last.parent().unwrap_or(last).to_path_buf()
                } else {
                    last.clone()
                };
                if dir.exists() {
                    roots.push(dir);
                }
            }
        }
        roots
    }

    pub fn load_path(&mut self, path: &Path) -> LoadWorkspaceResultDto {
        let norm = normalize_path(path);
        let loaded = self.adapter.load_projects(&norm);
        self.last_loaded_path = Some(norm);
        self.projects = loaded;
        self.rebuild_index();
        self.refresh_git_status();
        self.load_summary()
    }

    pub fn load_summary(&self) -> LoadWorkspaceResultDto {
        let roots = self.get_all_root_objects();
        let git_changed_count = roots
            .iter()
            .filter(|o| o.git_status != GitChangeKind::None)
            .count();
        let objects = self
            .get_all_objects_including_members()
            .iter()
            .map(|o| WorkspaceObjectSummaryDto {
                name: o.name.clone(),
                qualified_name: o.qualified_name.clone(),
                kind: o.kind.format_kind().to_string(),
                uri: o.uri.clone(),
                file_path: o.file_path.to_string_lossy().into_owned(),
                git_status: o.git_status.as_label().map(|s| s.to_string()),
                parent_qualified_name: o.parent_qualified_name.clone(),
            })
            .collect();
        let workspace_path = self
            .last_loaded_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned());
        let workspace_name = self
            .last_loaded_path
            .as_ref()
            .and_then(|p| p.file_name().and_then(|n| n.to_str()))
            .map(|s| s.to_string())
            .or_else(|| self.projects.first().map(|p| p.name.clone()));

        LoadWorkspaceResultDto {
            root_count: self.symbols_root_count(),
            git_changed_count,
            objects,
            workspace_name,
            workspace_path,
        }
    }

    fn symbols_root_count(&self) -> usize {
        self.projects.iter().map(|p| p.root_objects.len()).sum()
    }

    pub fn refresh_git_status(&mut self) -> HashMap<String, String> {
        #[cfg(test)]
        {
            self.git_refresh_count += 1;
        }
        let target = self
            .last_loaded_path
            .clone()
            .or_else(|| self.projects.first().map(|p| p.project_path.clone()));
        let changed = get_changed_files(target.as_deref());

        let mut git_map = HashMap::new();
        for proj in &mut self.projects {
            for root in &mut proj.root_objects {
                let key = normalize_path_key(&root.file_path);
                let status = changed.get(&key).copied().unwrap_or(GitChangeKind::None);
                set_git_status_recursive(root, status);
                if let Some(label) = status.as_label() {
                    git_map.insert(root.uri.clone(), label.to_string());
                }
            }
        }
        self.sync_git_statuses_to_flat_symbols();
        git_map
    }

    pub(crate) fn current_git_statuses(&self) -> HashMap<String, String> {
        let mut git_map = HashMap::new();
        for proj in &self.projects {
            for root in &proj.root_objects {
                if let Some(label) = root.git_status.as_label() {
                    git_map.insert(root.uri.clone(), label.to_string());
                }
            }
        }
        git_map
    }

    pub fn reload_file(&mut self, file_path: &Path) -> Vec<String> {
        let affected_uris = self.reload_file_no_refresh(file_path);
        if !affected_uris.is_empty() {
            self.rebuild_index();
            self.refresh_git_status();
        }
        affected_uris
    }

    pub fn reload_file_no_refresh(&mut self, file_path: &Path) -> Vec<String> {
        let norm = normalize_path(file_path);
        let mut parsed_list = self.adapter.parse_file(&norm);
        if parsed_list.is_empty() {
            return Vec::new();
        }

        let target_key = normalize_path_key(&norm);
        if self.projects.is_empty() {
            let name = norm
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Workspace")
                .to_string();
            let root_dir = norm
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| norm.clone());
            self.projects.push(PlcProjectIr {
                name,
                project_path: root_dir.clone(),
                root_dir,
                root_objects: Vec::new(),
            });
        }

        // Prefer project that already tracks this file (supports relative ..\Shared\ Compile includes),
        // then case-insensitive normalized root_dir prefix match. Never fall back to projects[0].
        let proj_idx = self
            .projects
            .iter()
            .position(|p| {
                p.root_objects
                    .iter()
                    .any(|o| normalize_path_key(&o.file_path) == target_key)
            })
            .or_else(|| {
                self.projects.iter().position(|p| {
                    let root_key = normalize_path_key(&p.root_dir);
                    let root_prefix = if root_key.ends_with('\\') {
                        root_key.clone()
                    } else {
                        format!("{}\\", root_key)
                    };
                    target_key == root_key || target_key.starts_with(&root_prefix)
                })
            });

        let Some(proj_idx) = proj_idx else {
            return Vec::new();
        };

        let proj = &mut self.projects[proj_idx];
        let is_plcproj = proj
            .project_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("plcproj"))
            .unwrap_or(false);
        let existing_explicit = proj
            .root_objects
            .iter()
            .find(|o| normalize_path_key(&o.file_path) == target_key)
            .map(|o| o.is_explicit_compile);
        let explicit_flag = existing_explicit.unwrap_or(!is_plcproj);
        for sym in &mut parsed_list {
            set_explicit_compile_recursive(sym, explicit_flag);
        }

        let affected_uris: Vec<String> = parsed_list
            .iter()
            .flat_map(collect_uris_recursive)
            .collect();

        proj.root_objects
            .retain(|o| normalize_path_key(&o.file_path) != target_key);
        proj.root_objects.extend(parsed_list);
        affected_uris
    }

    pub fn remove_file(&mut self, file_path: &Path) -> Vec<String> {
        let removed_uris = self.remove_file_no_refresh(file_path);
        if !removed_uris.is_empty() {
            self.rebuild_index();
            self.refresh_git_status();
        }
        removed_uris
    }

    pub fn remove_file_no_refresh(&mut self, file_path: &Path) -> Vec<String> {
        let norm = normalize_path(file_path);
        let target_key = normalize_path_key(&norm);
        let mut removed_uris = Vec::new();

        for proj in &mut self.projects {
            let mut kept = Vec::with_capacity(proj.root_objects.len());
            for obj in proj.root_objects.drain(..) {
                if normalize_path_key(&obj.file_path) == target_key {
                    removed_uris.extend(collect_uris_recursive(&obj));
                } else {
                    kept.push(obj);
                }
            }
            proj.root_objects = kept;
        }

        removed_uris
    }

    pub fn all_uris(&self) -> Vec<String> {
        self.symbols.iter().map(|s| s.uri.clone()).collect()
    }

    pub(crate) fn rebuild_index(&mut self) {
        self.symbols.clear();
        self.by_uri.clear();
        self.by_qualified_name.clear();
        self.by_file_path.clear();
        self.unqualified_globals.clear();
        self.enum_constants.clear();

        let mut roots_snapshot = Vec::new();
        for proj in &self.projects {
            for root in &proj.root_objects {
                roots_snapshot.push(root.clone());
            }
        }

        let mut explicit_qnames: HashMap<String, bool> = HashMap::new();
        for root in roots_snapshot {
            self.index_object_recursive(root, true, &mut explicit_qnames);
        }
    }

    fn sync_git_statuses_to_flat_symbols(&mut self) {
        let mut by_uri_status = HashMap::new();
        for proj in &self.projects {
            for root in &proj.root_objects {
                collect_git_status_recursive(root, &mut by_uri_status);
            }
        }
        for sym in &mut self.symbols {
            if let Some(status) = by_uri_status.get(&sym.uri.to_ascii_lowercase()) {
                sym.git_status = *status;
            }
        }
    }

    fn index_object_recursive(
        &mut self,
        sym: PlcSymbolIr,
        is_root: bool,
        explicit_qnames: &mut HashMap<String, bool>,
    ) {
        let members = sym.members.clone();
        let idx = self.symbols.len();

        let uri_key = sym.uri.to_ascii_lowercase();
        let qname_key = sym.qualified_name.to_ascii_lowercase();
        let file_key = normalize_path_key(&sym.file_path);
        let is_explicit = sym.is_explicit_compile;

        self.by_uri.insert(uri_key, idx);
        let should_replace_qname = match explicit_qnames.get(&qname_key) {
            None => true,
            Some(&prev_explicit) => is_explicit || !prev_explicit,
        };
        if should_replace_qname {
            self.by_qualified_name.insert(qname_key.clone(), idx);
            explicit_qnames.insert(qname_key, is_explicit);
        }
        if is_root {
            self.by_file_path.entry(file_key).or_default().push(idx);
        }

        if should_replace_qname && sym.kind == PlcObjectKind::Gvl {
            let qualified_only = sym
                .pragmas
                .iter()
                .any(|p| p.to_ascii_lowercase().contains("qualified_only"));
            if !qualified_only {
                for v in &sym.variables {
                    self.unqualified_globals
                        .insert(v.name.to_ascii_lowercase(), idx);
                }
            }
        }

        if should_replace_qname && sym.kind == PlcObjectKind::Enum {
            self.index_enum_values(&sym, idx);
        }

        self.symbols.push(sym);

        for m in members {
            self.index_object_recursive(m, false, explicit_qnames);
        }
    }

    fn index_enum_values(&mut self, enum_sym: &PlcSymbolIr, idx: usize) {
        let qualified_only = enum_sym
            .pragmas
            .iter()
            .any(|p| p.to_ascii_lowercase().contains("qualified_only"));
        let tokens = tokenize(&enum_sym.declaration_text);
        let mut paren_depth = 0usize;
        let mut expect_item = false;
        for t in &tokens {
            if matches!(t.kind, StTokenKind::Comment | StTokenKind::Pragma) {
                continue;
            }
            if t.kind == StTokenKind::LParen {
                paren_depth += 1;
                if paren_depth == 1 {
                    expect_item = true;
                }
                continue;
            }
            if t.kind == StTokenKind::RParen {
                paren_depth = paren_depth.saturating_sub(1);
                if paren_depth == 0 {
                    expect_item = false;
                }
                continue;
            }
            if paren_depth == 1 {
                if t.kind == StTokenKind::Comma {
                    expect_item = true;
                    continue;
                }
                if expect_item && t.kind == StTokenKind::Identifier {
                    let qual = format!("{}.{}", enum_sym.name, t.text).to_ascii_lowercase();
                    self.enum_constants.insert(qual, idx);
                    if !qualified_only {
                        self.enum_constants.insert(t.text.to_ascii_lowercase(), idx);
                    }
                    expect_item = false;
                } else {
                    expect_item = false;
                }
            }
        }
    }

    pub fn get_by_uri(&self, uri: &str) -> Option<&PlcSymbolIr> {
        let idx = self.by_uri.get(&uri.trim().to_ascii_lowercase())?;
        self.symbols.get(*idx)
    }

    pub fn get_by_name(&self, qualified_name: &str) -> Option<&PlcSymbolIr> {
        let idx = self
            .by_qualified_name
            .get(&qualified_name.trim().to_ascii_lowercase())?;
        self.symbols.get(*idx)
    }

    pub fn get_by_file_path(&self, file_path: &Path) -> Option<&PlcSymbolIr> {
        let key = normalize_path_key(file_path);
        let idx = self.by_file_path.get(&key)?.first()?;
        self.symbols.get(*idx)
    }

    /// Resolves a nested member (Method, Property, Get/Set, Action, Transition) inside `file_path`
    /// from an IDE window caption or Solution Explorer label (e.g. `"MoveAbs"`, `"MoveAbs*"`,
    /// `"MoveAbs (METHOD)"`, `"FB_Axis.MoveAbs"`, `"MyProp.Get"`, `"FB_Axis.TcPOU [MoveAbs]"`).
    pub fn get_member_in_file(&self, file_path: &Path, member_hint: &str) -> Option<&PlcSymbolIr> {
        let cleaned = normalize_member_hint(member_hint)?;
        let file_key = normalize_path_key(file_path);

        let candidates: Vec<&PlcSymbolIr> = self
            .symbols
            .iter()
            .filter(|s| normalize_path_key(&s.file_path) == file_key)
            .collect();

        if candidates.is_empty() {
            return None;
        }

        let lower = cleaned.to_ascii_lowercase();
        let dot_suffix = format!(".{}", lower);

        // 1. Exact qualified name match (prefer nested members if ambiguous)
        if let Some(sym) = candidates
            .iter()
            .copied()
            .find(|s| s.qualified_name.eq_ignore_ascii_case(&cleaned))
        {
            return Some(sym);
        }

        // 2. Suffix match on qualified name (e.g. "MyProp.Get" -> "FB_Axis.MyProp.Get")
        if let Some(sym) = candidates
            .iter()
            .copied()
            .find(|s| s.qualified_name.to_ascii_lowercase().ends_with(&dot_suffix))
        {
            return Some(sym);
        }

        // 3. Exact member name match (non-root first so a member sharing name with parent isn't shadowed)
        if let Some(sym) = candidates
            .iter()
            .copied()
            .find(|s| s.parent_qualified_name.is_some() && s.name.eq_ignore_ascii_case(&cleaned))
        {
            return Some(sym);
        }

        // 4. Exact root name match
        if let Some(sym) = candidates
            .iter()
            .copied()
            .find(|s| s.name.eq_ignore_ascii_case(&cleaned))
        {
            return Some(sym);
        }

        // 5. Fallback: if hint contains dot segments (e.g. "POU_Name.Member"), try the tail segments
        if let Some((_, tail)) = cleaned.rsplit_once('.') {
            let tail_lower = tail.trim().to_ascii_lowercase();
            if !tail_lower.is_empty() {
                if let Some(sym) = candidates.iter().copied().find(|s| {
                    s.parent_qualified_name.is_some() && s.name.eq_ignore_ascii_case(&tail_lower)
                }) {
                    return Some(sym);
                }
            }
        }

        None
    }

    /// Returns every indexed URI (root objects and nested members) that originates from `file_path`.
    pub fn uris_for_file(&self, file_path: &Path) -> Vec<String> {
        let key = normalize_path_key(file_path);
        self.by_file_path
            .get(&key)
            .map(|indices| {
                indices
                    .iter()
                    .filter_map(|idx| self.symbols.get(*idx))
                    .flat_map(collect_uris_recursive)
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_all_root_objects(&self) -> Vec<&PlcSymbolIr> {
        self.projects
            .iter()
            .flat_map(|p| p.root_objects.iter())
            .collect()
    }

    pub fn get_all_objects_including_members(&self) -> &[PlcSymbolIr] {
        &self.symbols
    }

    pub fn get_unqualified_global_owner(&self, name: &str) -> Option<&PlcSymbolIr> {
        let idx = self
            .unqualified_globals
            .get(&name.trim().to_ascii_lowercase())?;
        self.symbols.get(*idx)
    }

    pub fn get_enum_owner(&self, name_or_qualified: &str) -> Option<&PlcSymbolIr> {
        let idx = self
            .enum_constants
            .get(&name_or_qualified.trim().to_ascii_lowercase())?;
        self.symbols.get(*idx)
    }

    pub fn build_project_overview(&self) -> Option<OutlineFileDto> {
        let proj = self
            .projects
            .iter()
            .find(|p| !p.root_objects.is_empty())
            .or_else(|| self.projects.first())?;
        let proj_uri = if proj.project_path.as_os_str().is_empty() {
            "file:///twincat/project".to_string()
        } else {
            path_to_file_uri(&proj.project_path)
        };
        let display_name = proj
            .project_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&proj.name)
            .to_string();

        let parts = self
            .projects
            .iter()
            .flat_map(|p| p.root_objects.iter())
            .map(|r| self.build_member_header_symbol(r))
            .collect();

        Some(OutlineFileDto {
            class_type: "File".to_string(),
            language: "iecst".to_string(),
            uri: proj_uri,
            display_text: display_name,
            parts,
        })
    }

    pub fn resolve_definition_at(
        &mut self,
        uri: &str,
        line: usize,
        character: usize,
        end_line: isize,
        end_char: isize,
    ) -> ResolveDefinitionOutcome {
        if self.get_by_uri(uri).is_none() {
            if uri.to_ascii_lowercase().ends_with(".plcproj") {
                let roots = self.get_all_root_objects();
                if let Some(root) = roots.get(line) {
                    return ResolveDefinitionOutcome::Found(vec![self.build_symbol_outline(root)]);
                }
            }

            let base_uri = strip_fragment(uri);
            if let Some(path) = file_uri_to_path(base_uri) {
                if path.is_file() {
                    self.reload_file(&path);
                }
            }
        }

        let Some(source_obj) = self.get_by_uri(uri).cloned() else {
            return ResolveDefinitionOutcome::NotFound;
        };

        if line == 0 && character == 0 && (uri.contains('#') || (end_line == 0 && end_char == 0)) {
            return ResolveDefinitionOutcome::Found(vec![self.build_symbol_outline(&source_obj)]);
        }

        let Some(chain) = find_dotted_chain_at(&source_obj.virtual_text, line, character) else {
            return ResolveDefinitionOutcome::NotFound;
        };
        if chain.segments.is_empty() {
            return ResolveDefinitionOutcome::NotFound;
        }

        let Some(resolved) = self.resolve_chain(&source_obj, &chain) else {
            return ResolveDefinitionOutcome::NotFound;
        };

        if resolved.uri.eq_ignore_ascii_case(&source_obj.uri) {
            return ResolveDefinitionOutcome::SelfReference;
        }

        ResolveDefinitionOutcome::Found(vec![self.build_symbol_outline(resolved)])
    }

    pub fn resolve_parent_definer(&self, uri: &str) -> ResolveParentOutcome {
        let Some(obj) = self.get_by_uri(uri) else {
            return ResolveParentOutcome::NotFound;
        };

        if let Some(parent_qname) = &obj.parent_qualified_name {
            if let Some(parent) = self.get_by_name(parent_qname) {
                return ResolveParentOutcome::Symbol(Box::new(self.build_symbol_outline(parent)));
            }
        }

        match self.build_project_overview() {
            Some(ov) => ResolveParentOutcome::Overview(ov),
            None => ResolveParentOutcome::NotFound,
        }
    }

    pub fn get_enclosing_root<'a>(&'a self, sym: &'a PlcSymbolIr) -> &'a PlcSymbolIr {
        let mut cur = sym;
        let mut visited = HashSet::new();
        while let Some(parent_qname) = &cur.parent_qualified_name {
            if !visited.insert(cur.qualified_name.to_ascii_lowercase()) {
                break;
            }
            if let Some(parent) = self.get_by_name(parent_qname) {
                cur = parent;
            } else {
                break;
            }
        }
        cur
    }

    pub fn find_variable_in_hierarchy<'a>(
        &'a self,
        context_obj: &'a PlcSymbolIr,
        root_obj: Option<&'a PlcSymbolIr>,
        name: &str,
    ) -> Option<(&'a PlcVariable, &'a PlcSymbolIr)> {
        if let Some(local) = context_obj
            .variables
            .iter()
            .find(|v| v.name.eq_ignore_ascii_case(name))
        {
            return Some((local, context_obj));
        }

        let mut queue = VecDeque::new();
        let mut visited = HashSet::new();
        if let Some(root) = root_obj {
            queue.push_back(root);
        }
        while let Some(obj) = queue.pop_front() {
            if !visited.insert(obj.qualified_name.to_ascii_lowercase()) {
                continue;
            }
            if let Some(found) = obj
                .variables
                .iter()
                .find(|v| v.name.eq_ignore_ascii_case(name))
            {
                return Some((found, obj));
            }
            for ext in &obj.extends_types {
                if let Some(base) = self.get_by_name(ext) {
                    queue.push_back(base);
                }
            }
        }

        None
    }

    pub fn find_member_in_hierarchy<'a>(
        &'a self,
        type_obj: &'a PlcSymbolIr,
        member_name: &str,
    ) -> Option<&'a PlcSymbolIr> {
        let mut queue = VecDeque::new();
        let mut visited = HashSet::new();
        queue.push_back(type_obj);
        while let Some(obj) = queue.pop_front() {
            if !visited.insert(obj.qualified_name.to_ascii_lowercase()) {
                continue;
            }
            if let Some(member) = obj
                .members
                .iter()
                .find(|m| m.name.eq_ignore_ascii_case(member_name))
            {
                return Some(member);
            }
            for ext in &obj.extends_types {
                if let Some(base) = self.get_by_name(ext) {
                    queue.push_back(base);
                }
            }
        }
        None
    }

    pub(crate) fn resolve_first_segment<'a>(
        &'a self,
        context_obj: &'a PlcSymbolIr,
        enclosing_root: &'a PlcSymbolIr,
        first: &str,
    ) -> Option<ResolvedChainStep<'a>> {
        if first.eq_ignore_ascii_case("THIS") {
            return Some(ResolvedChainStep::SelfRef(enclosing_root));
        }
        if first.eq_ignore_ascii_case("SUPER") {
            return Some(
                enclosing_root
                    .extends_type
                    .as_deref()
                    .and_then(|ext| self.get_by_name(ext))
                    .map(ResolvedChainStep::SuperRef)
                    .unwrap_or(ResolvedChainStep::SuperUnresolved),
            );
        }
        if let Some((var_decl, owner)) =
            self.find_variable_in_hierarchy(context_obj, Some(enclosing_root), first)
        {
            let type_target = self.get_by_name(&var_decl.type_name);
            return Some(ResolvedChainStep::Variable {
                var_decl,
                owner,
                type_target,
            });
        }
        if let Some(member) = self.find_member_in_hierarchy(enclosing_root, first) {
            return Some(ResolvedChainStep::Member(member));
        }
        if let Some(direct) = self.get_by_name(first) {
            return Some(ResolvedChainStep::DirectSymbol(direct));
        }
        if let Some(gvl_owner) = self.get_unqualified_global_owner(first) {
            let var_decl = gvl_owner
                .variables
                .iter()
                .find(|v| v.name.eq_ignore_ascii_case(first));
            let type_target = var_decl.and_then(|v| self.get_by_name(&v.type_name));
            return Some(ResolvedChainStep::UnqualifiedGlobal {
                gvl_owner,
                var_decl,
                type_target,
            });
        }
        if let Some(enum_owner) = self.get_enum_owner(first) {
            return Some(ResolvedChainStep::EnumLiteral(enum_owner));
        }
        None
    }

    fn advance_chain_step<'a>(
        &'a self,
        initial: ResolvedChainStep<'a>,
        segments: &[String],
        target_idx: usize,
    ) -> Option<ResolvedChainStep<'a>> {
        let mut step = initial;
        for seg in segments.iter().take(target_idx + 1).skip(1) {
            let cur_t = step.next_type()?;

            if let Some(member) = self.find_member_in_hierarchy(cur_t, seg) {
                step = ResolvedChainStep::Member(member);
                continue;
            }
            if let Some((var_decl, owner)) =
                self.find_variable_in_hierarchy(cur_t, Some(cur_t), seg)
            {
                let type_target = self.get_by_name(&var_decl.type_name);
                step = ResolvedChainStep::Field {
                    container: cur_t,
                    var_decl,
                    owner,
                    type_target,
                };
                continue;
            }
            if cur_t.kind == PlcObjectKind::Enum {
                let key = format!("{}.{}", cur_t.name, seg);
                if let Some(enum_obj) = self.get_enum_owner(&key) {
                    step = ResolvedChainStep::EnumLiteral(enum_obj);
                    continue;
                }
            }
            return None;
        }
        Some(step)
    }

    pub(crate) fn resolve_chain_step<'a>(
        &'a self,
        context_obj: &'a PlcSymbolIr,
        segments: &[String],
        target_idx: usize,
    ) -> Option<ResolvedChainStep<'a>> {
        let first = segments.first()?;
        let clamped_idx = target_idx.min(segments.len() - 1);
        let enclosing_root = self.get_enclosing_root(context_obj);
        let initial = self.resolve_first_segment(context_obj, enclosing_root, first)?;
        if clamped_idx == 0 {
            return Some(initial);
        }
        self.advance_chain_step(initial, segments, clamped_idx)
    }

    fn resolve_gvl_root<'a>(
        &'a self,
        context_obj: &'a PlcSymbolIr,
        enclosing_root: &'a PlcSymbolIr,
        first: &str,
    ) -> Option<(&'a PlcSymbolIr, bool)> {
        match self.resolve_first_segment(context_obj, enclosing_root, first)? {
            ResolvedChainStep::DirectSymbol(s) if s.kind == PlcObjectKind::Gvl => Some((s, true)),
            ResolvedChainStep::UnqualifiedGlobal { gvl_owner, .. } => Some((gvl_owner, false)),
            _ => None,
        }
    }

    pub fn resolve_chain<'a>(
        &'a self,
        context_obj: &'a PlcSymbolIr,
        chain: &DottedChainMatch,
    ) -> Option<&'a PlcSymbolIr> {
        let target_idx = chain
            .selected_segment_index
            .min(chain.segments.len().saturating_sub(1));
        self.resolve_chain_step(context_obj, &chain.segments, target_idx)
            .and_then(|step| step.as_symbol_target())
    }

    pub fn build_symbol_outline(&self, obj: &PlcSymbolIr) -> OutlineSymbolDto {
        let lines = split_lines(&obj.virtual_text);
        let header_range = [
            SourcePosition::new(0, 0),
            SourcePosition::new(obj.header_end_line, obj.header_end_char),
        ];

        let mut attributes = Vec::new();

        for ext in &obj.extends_types {
            let base_obj = self.get_by_name(ext);
            attributes.push(OutlineAttributeDto {
                uri: base_obj.map(|b| b.uri.clone()).unwrap_or_else(|| obj.uri.clone()),
                kind: format!("EXTENDS {}", ext),
                definition_range: base_obj
                    .map(|_| [SourcePosition::new(0, 0), SourcePosition::new(0, 0)]),
                usage_lines: Vec::new(),
            });
        }

        for iface in &obj.implements_types {
            let iface_obj = self.get_by_name(iface);
            attributes.push(OutlineAttributeDto {
                uri: iface_obj
                    .map(|i| i.uri.clone())
                    .unwrap_or_else(|| obj.uri.clone()),
                kind: format!("IMPLEMENTS {}", iface),
                definition_range: iface_obj
                    .map(|_| [SourcePosition::new(0, 0), SourcePosition::new(0, 0)]),
                usage_lines: Vec::new(),
            });
        }

        for pragma in &obj.pragmas {
            attributes.push(OutlineAttributeDto {
                uri: obj.uri.clone(),
                kind: pragma.clone(),
                definition_range: None,
                usage_lines: Vec::new(),
            });
        }

        if let Some(git_label) = obj.git_status.as_label() {
            attributes.push(OutlineAttributeDto {
                uri: obj.uri.clone(),
                kind: format!("GIT: {}", git_label),
                definition_range: None,
                usage_lines: Vec::new(),
            });
        }

        for gvl_access in self.detect_gvl_accesses(obj) {
            let gvl_obj = self.get_by_name(&gvl_access.gvl_name);
            let access_label = if gvl_access.is_write {
                format!("GVL Write: {}.{}", gvl_access.gvl_name, gvl_access.symbol_name)
            } else {
                format!("GVL Read: {}.{}", gvl_access.gvl_name, gvl_access.symbol_name)
            };
            let definition_range = gvl_obj.map(|g| {
                g.variables
                    .iter()
                    .find(|v| v.name.eq_ignore_ascii_case(&gvl_access.symbol_name))
                    .map(|v| {
                        [
                            SourcePosition::new(v.line, v.start_col),
                            SourcePosition::new(v.line, v.end_col),
                        ]
                    })
                    .unwrap_or([SourcePosition::new(0, 0), SourcePosition::new(0, 0)])
            });
            attributes.push(OutlineAttributeDto {
                uri: gvl_obj
                    .map(|g| g.uri.clone())
                    .unwrap_or_else(|| obj.uri.clone()),
                kind: access_label,
                definition_range,
                usage_lines: gvl_access.usage_lines,
            });
        }

        let mut parts = Vec::new();

        if !obj.declaration_text.is_empty() {
            let decl_lines = split_lines(&obj.declaration_text);
            let decl_end_line = decl_lines.len().saturating_sub(1);
            let decl_end_col = decl_lines
                .last()
                .map(|l| l.encode_utf16().count())
                .unwrap_or(0);
            parts.push(OutlinePartDto::Text(OutlineTextPartBodyDto {
                language: "iecst".to_string(),
                uri: obj.uri.clone(),
                display_text: obj.declaration_text.clone(),
                display_text_range: Some([
                    SourcePosition::new(0, 0),
                    SourcePosition::new(decl_end_line, decl_end_col),
                ]),
            }));
        }

        for member in &obj.members {
            parts.push(OutlinePartDto::Symbol(Box::new(
                self.build_member_header_symbol(member),
            )));
        }

        if !obj.implementation_text.is_empty() {
            let impl_start = obj.implementation_start_line;
            let impl_end = obj.implementation_end_line;
            let impl_end_col = lines
                .get(impl_end)
                .map(|l| l.encode_utf16().count())
                .unwrap_or(0);
            parts.push(OutlinePartDto::Text(OutlineTextPartBodyDto {
                language: "iecst".to_string(),
                uri: obj.uri.clone(),
                display_text: obj.implementation_text.clone(),
                display_text_range: Some([
                    SourcePosition::new(impl_start, 0),
                    SourcePosition::new(impl_end, impl_end_col),
                ]),
            }));
        }

        let decl_phys_start = obj.line_map.physical_line_1based(obj.declaration_start_line);

        OutlineSymbolDto {
            class_type: "Symbol".to_string(),
            language: "iecst".to_string(),
            uri: obj.uri.clone(),
            display_text: obj.qualified_name.clone(),
            display_text_range: Some(header_range),
            kind: obj.kind.format_kind().to_string(),
            attributes,
            parts,
            var_ranges: obj.var_ranges.clone(),
            git_status: obj.git_status.as_label().map(|s| s.to_string()),
            physical_file_path: obj.file_path.to_string_lossy().into_owned(),
            declaration_physical_start_line: decl_phys_start,
        }
    }

    fn build_member_header_symbol(&self, member: &PlcSymbolIr) -> OutlineSymbolDto {
        let lines = split_lines(&member.virtual_text);
        let label = get_heading_display_text(member, &lines);
        let zero = SourcePosition::new(0, 0);
        let end_pos = SourcePosition::new(member.header_end_line, member.header_end_char);

        OutlineSymbolDto {
            class_type: "Symbol".to_string(),
            language: "iecst".to_string(),
            uri: member.uri.clone(),
            display_text: format!("{} {}", member.kind.format_short_tag(), label)
                .trim()
                .to_string(),
            display_text_range: Some([zero, end_pos]),
            kind: member.kind.format_kind().to_string(),
            attributes: Vec::new(),
            parts: Vec::new(),
            var_ranges: Vec::new(),
            git_status: member.git_status.as_label().map(|s| s.to_string()),
            physical_file_path: member.file_path.to_string_lossy().into_owned(),
            declaration_physical_start_line: member
                .line_map
                .physical_line_1based(member.declaration_start_line),
        }
    }

    pub fn detect_gvl_accesses(&self, obj: &PlcSymbolIr) -> Vec<GvlAccessRecord> {
        let mut results: Vec<GvlAccessRecord> = Vec::new();
        if obj.kind == PlcObjectKind::Gvl {
            return results;
        }

        let enclosing_root = self.get_enclosing_root(obj);
        let mut seen_idx: HashMap<String, usize> = HashMap::new();
        for occ in obj
            .declaration_chains
            .iter()
            .chain(obj.implementation_chains.iter())
        {
            let Some(first) = occ.segments.first() else {
                continue;
            };
            let Some((gvl_obj, is_direct)) = self.resolve_gvl_root(obj, enclosing_root, first)
            else {
                continue;
            };
            if gvl_obj.uri.eq_ignore_ascii_case(&obj.uri) {
                continue;
            }
            let symbol_name = if is_direct {
                occ.segments
                    .get(1)
                    .cloned()
                    .unwrap_or_else(|| gvl_obj.name.clone())
            } else {
                first.clone()
            };
            let line = occ
                .segment_tokens
                .first()
                .map(|t| t.start_line)
                .unwrap_or(occ.line);

            let dedup_key = format!(
                "{}.{}:{}",
                gvl_obj.name.to_ascii_lowercase(),
                symbol_name.to_ascii_lowercase(),
                if occ.is_write_target { "W" } else { "R" }
            );
            if let Some(&idx) = seen_idx.get(&dedup_key) {
                results[idx].usage_lines.push(line);
            } else {
                seen_idx.insert(dedup_key, results.len());
                results.push(GvlAccessRecord {
                    gvl_name: gvl_obj.name.clone(),
                    symbol_name,
                    is_write: occ.is_write_target,
                    usage_lines: vec![line],
                });
            }
        }

        for rec in &mut results {
            rec.usage_lines.sort_unstable();
            rec.usage_lines.dedup();
        }

        results
    }

    pub fn build_auto_expand_graph(
        &self,
        qualified_name_or_uri: &str,
        max_depth: usize,
    ) -> Option<AutoExpandGraphDto> {
        let root = self
            .get_by_name(qualified_name_or_uri)
            .or_else(|| self.get_by_uri(qualified_name_or_uri))?;

        let clamped_depth = max_depth.clamp(1, 3);
        let mut nodes = vec![self.build_symbol_outline(root)];
        let mut edges: Vec<AutoExpandEdgeDto> = Vec::new();
        let mut visited_uris = HashSet::new();
        let mut edge_keys: HashMap<String, usize> = HashMap::new();
        let mut queue = VecDeque::new();

        visited_uris.insert(root.uri.to_ascii_lowercase());
        queue.push_back((root, 0usize));

        while let Some((current, depth)) = queue.pop_front() {
            if depth >= clamped_depth {
                continue;
            }

            for dep in self.resolve_dependencies(current, false) {
                let edge_key = format!(
                    "{}->{}",
                    current.uri.to_ascii_lowercase(),
                    dep.target.uri.to_ascii_lowercase()
                );
                let occ_line = dep.anchor_range.map(|r| r[0].line);
                if let Some(&idx) = edge_keys.get(&edge_key) {
                    if edge_kind_priority(&dep.edge_kind) > edge_kind_priority(&edges[idx].edge_kind)
                    {
                        edges[idx].edge_kind = dep.edge_kind;
                        edges[idx].label = dep.label.clone();
                        edges[idx].anchor_range = dep.anchor_range;
                    }
                    if let Some(line) = occ_line {
                        push_occurrence(&mut edges[idx].occurrences, &dep.label, line, dep.role);
                    }
                } else {
                    let mut occurrences = Vec::new();
                    if let Some(line) = occ_line {
                        push_occurrence(&mut occurrences, &dep.label, line, dep.role);
                    }
                    edge_keys.insert(edge_key, edges.len());
                    edges.push(AutoExpandEdgeDto {
                        source_uri: current.uri.clone(),
                        target_uri: dep.target.uri.clone(),
                        label: dep.label,
                        edge_kind: dep.edge_kind,
                        anchor_range: dep.anchor_range,
                        occurrences,
                    });
                }

                if visited_uris.insert(dep.target.uri.to_ascii_lowercase()) {
                    nodes.push(self.build_symbol_outline(dep.target));
                    queue.push_back((dep.target, depth + 1));
                }
            }
        }

        for edge in &mut edges {
            sort_occurrences(&mut edge.occurrences);
        }

        Some(AutoExpandGraphDto {
            root_uri: root.uri.clone(),
            nodes,
            edges,
        })
    }

    fn resolve_dependencies<'a>(
        &'a self,
        obj: &'a PlcSymbolIr,
        collapse_by_target: bool,
    ) -> Vec<ResolvedDependency<'a>> {
        let mut deps: Vec<ResolvedDependency<'a>> = Vec::new();
        let mut seen_idx: HashMap<String, usize> = HashMap::new();
        let self_key = obj.uri.to_ascii_lowercase();

        let mut push_dep = |target: Option<&'a PlcSymbolIr>,
                            label: String,
                            edge_kind: &str,
                            role: &'static str,
                            anchor_range: Option<[SourcePosition; 2]>| {
            let Some(t) = target else {
                return;
            };
            let key = t.uri.to_ascii_lowercase();
            if key == self_key {
                return;
            }
            if collapse_by_target {
                if let Some(&idx) = seen_idx.get(&key) {
                    if edge_kind_priority(edge_kind) > edge_kind_priority(&deps[idx].edge_kind) {
                        deps[idx].edge_kind = edge_kind.to_string();
                        deps[idx].label = label;
                        deps[idx].role = role;
                        deps[idx].anchor_range = anchor_range;
                    }
                    return;
                }
                seen_idx.insert(key, deps.len());
            }
            deps.push(ResolvedDependency {
                target: t,
                label,
                edge_kind: edge_kind.to_string(),
                role,
                anchor_range,
            });
        };

        for ext in &obj.extends_types {
            push_dep(
                self.get_by_name(ext),
                "EXTENDS".to_string(),
                "extends",
                "inherit",
                find_identifier_range_in_header(obj, ext),
            );
        }

        for iface in &obj.implements_types {
            push_dep(
                self.get_by_name(iface),
                "IMPLEMENTS".to_string(),
                "implements",
                "inherit",
                find_identifier_range_in_header(obj, iface),
            );
        }

        for v in &obj.variables {
            if !v.type_name.is_empty() {
                let range = [
                    SourcePosition::new(v.line, v.start_col),
                    SourcePosition::new(v.line, v.end_col),
                ];
                push_dep(
                    self.get_by_name(&v.type_name),
                    v.name.clone(),
                    "call",
                    "decl",
                    Some(range),
                );
            }
        }

        let enclosing_root = self.get_enclosing_root(obj);
        if obj.kind != PlcObjectKind::Gvl {
            for occ in &obj.declaration_chains {
                let Some(first) = occ.segments.first() else {
                    continue;
                };
                let Some((root_gvl, is_direct)) = self.resolve_gvl_root(obj, enclosing_root, first)
                else {
                    continue;
                };
                if root_gvl.uri.eq_ignore_ascii_case(&obj.uri) {
                    continue;
                }
                let gvl_label = if is_direct {
                    occ.segments
                        .get(1)
                        .map(|sym| format!("{}.{}", root_gvl.name, sym))
                        .unwrap_or_else(|| root_gvl.name.clone())
                } else {
                    format!("{}.{}", root_gvl.name, first)
                };
                let tok_idx = if is_direct && occ.segment_tokens.len() > 1 {
                    1
                } else {
                    0
                };
                let root_range = occ
                    .segment_tokens
                    .get(tok_idx)
                    .or_else(|| occ.segment_tokens.first())
                    .map(|tok| {
                        [
                            SourcePosition::new(tok.start_line, tok.start_col),
                            SourcePosition::new(tok.end_line, tok.end_col),
                        ]
                    })
                    .unwrap_or_else(|| {
                        [
                            SourcePosition::new(occ.line, 0),
                            SourcePosition::new(occ.line, 0),
                        ]
                    });
                push_dep(Some(root_gvl), gvl_label, "call", "access", Some(root_range));
            }
        }

        for occ in &obj.implementation_chains {
            let full_label = occ.segments.join(".");
            let chain_role = if occ.is_call { "call" } else { "access" };
            let mut seen_targets: HashSet<String> = HashSet::new();

            if obj.kind != PlcObjectKind::Gvl {
                if let Some(first) = occ.segments.first() {
                    if let Some((root_gvl, is_direct)) =
                        self.resolve_gvl_root(obj, enclosing_root, first)
                    {
                        if !root_gvl.uri.eq_ignore_ascii_case(&obj.uri) {
                            seen_targets.insert(root_gvl.uri.to_ascii_lowercase());
                            let tok_idx = if is_direct && occ.segment_tokens.len() > 1 {
                                1
                            } else {
                                0
                            };
                            let root_range = occ
                                .segment_tokens
                                .get(tok_idx)
                                .or_else(|| occ.segment_tokens.first())
                                .map(|tok| {
                                    [
                                        SourcePosition::new(tok.start_line, tok.start_col),
                                        SourcePosition::new(tok.end_line, tok.end_col),
                                    ]
                                })
                                .unwrap_or_else(|| {
                                    [
                                        SourcePosition::new(occ.line, 0),
                                        SourcePosition::new(occ.line, 0),
                                    ]
                                });
                            let gvl_label = if occ.is_write_target && is_direct {
                                full_label.clone()
                            } else if is_direct {
                                occ.segments
                                    .get(1)
                                    .map(|sym| format!("{}.{}", root_gvl.name, sym))
                                    .unwrap_or_else(|| root_gvl.name.clone())
                            } else {
                                format!("{}.{}", root_gvl.name, first)
                            };
                            let edge_kind = if occ.is_write_target {
                                "gvlWrite"
                            } else {
                                "call"
                            };
                            push_dep(
                                Some(root_gvl),
                                gvl_label,
                                edge_kind,
                                "access",
                                Some(root_range),
                            );
                        }
                    }
                }
            }

            if collapse_by_target {
                if let Some(last_idx) = occ.segments.len().checked_sub(1) {
                    if let Some(target) = self
                        .resolve_chain_step(obj, &occ.segments, last_idx)
                        .and_then(|s| s.as_symbol_target())
                    {
                        let kind = if occ.is_write_target && target.kind == PlcObjectKind::Gvl {
                            "gvlWrite"
                        } else {
                            "call"
                        };
                        let role = if kind == "gvlWrite" {
                            "access"
                        } else {
                            chain_role
                        };
                        let anchor_range = occ
                            .segment_tokens
                            .last()
                            .map(|tok| {
                                [
                                    SourcePosition::new(tok.start_line, tok.start_col),
                                    SourcePosition::new(tok.end_line, tok.end_col),
                                ]
                            })
                            .unwrap_or_else(|| {
                                [
                                    SourcePosition::new(occ.line, 0),
                                    SourcePosition::new(occ.line, 0),
                                ]
                            });
                        push_dep(Some(target), full_label, kind, role, Some(anchor_range));
                    }
                }
            } else {
                // Iterate longest prefix first so GVL_IO.bRunLight wins over bare GVL_IO.
                for (s, tok) in occ.segment_tokens.iter().enumerate().rev() {
                    if let Some(target) = self
                        .resolve_chain_step(obj, &occ.segments, s)
                        .and_then(|step| step.as_symbol_target())
                    {
                        if target.uri.eq_ignore_ascii_case(&obj.uri) {
                            continue;
                        }
                        if !seen_targets.insert(target.uri.to_ascii_lowercase()) {
                            continue;
                        }
                        let range = [
                            SourcePosition::new(tok.start_line, tok.start_col),
                            SourcePosition::new(tok.end_line, tok.end_col),
                        ];
                        let is_gvl_write =
                            occ.is_write_target && target.kind == PlcObjectKind::Gvl;
                        let label = if is_gvl_write {
                            full_label.clone()
                        } else {
                            occ.segments[..=s].join(".")
                        };
                        let edge_kind = if is_gvl_write { "gvlWrite" } else { "call" };
                        let role = if is_gvl_write { "access" } else { chain_role };
                        push_dep(Some(target), label, edge_kind, role, Some(range));
                    }
                }
            }
        }

        deps
    }

    pub fn compute_links_between_open_windows(
        &self,
        open_uris: &[String],
        focus_uri: Option<&str>,
        mode: &str,
    ) -> Vec<OpenWindowLinkDto> {
        let mut results = Vec::new();
        if open_uris.len() < 2 {
            return results;
        }

        let open_set: HashSet<String> = open_uris
            .iter()
            .map(|u| u.trim())
            .filter(|u| !u.is_empty())
            .map(|u| u.to_ascii_lowercase())
            .collect();

        let norm_mode = mode.trim().to_ascii_lowercase();
        let mut seen_pairs: HashMap<String, usize> = HashMap::new();

        // Sort URIs deterministically so output order is stable
        let mut sorted_uris: Vec<&String> = open_set.iter().collect();
        sorted_uris.sort();

        let match_direction = |src: &str, dst: &str| -> Option<&'static str> {
            if let Some(focus) = focus_uri.filter(|s| !s.is_empty()) {
                let is_out = src.eq_ignore_ascii_case(focus);
                let is_in = dst.eq_ignore_ascii_case(focus);
                let (include, direction) = match norm_mode.as_str() {
                    "outgoing" => (is_out, "outgoing"),
                    "incoming" => (is_in, "incoming"),
                    _ => (is_out || is_in, if is_out { "outgoing" } else { "incoming" }),
                };
                if include {
                    Some(direction)
                } else {
                    None
                }
            } else {
                Some(if norm_mode == "incoming" {
                    "incoming"
                } else {
                    "outgoing"
                })
            }
        };

        for src_uri in sorted_uris {
            let Some(src_obj) = self.get_by_uri(src_uri) else {
                continue;
            };
            let src_lower = src_obj.uri.to_ascii_lowercase();

            for dep in self.resolve_dependencies(src_obj, false) {
                let target_obj = dep.target;
                let anchor_range = dep.anchor_range;
                let label = dep.label;
                let edge_kind = dep.edge_kind;
                let target_lower = target_obj.uri.to_ascii_lowercase();
                if !open_set.contains(&target_lower) || src_lower == target_lower {
                    continue;
                }

                let Some(direction) = match_direction(&src_obj.uri, &target_obj.uri) else {
                    continue;
                };

                let pair_key = format!("{}->{}", src_lower, target_lower);
                let occ_line = anchor_range.map(|r| r[0].line);
                if let Some(&idx) = seen_pairs.get(&pair_key) {
                    if edge_kind_priority(&edge_kind) > edge_kind_priority(&results[idx].edge_kind) {
                        results[idx].edge_kind = edge_kind;
                        results[idx].label = label.clone();
                        results[idx].anchor_range = anchor_range;
                    }
                    if let Some(line) = occ_line {
                        push_occurrence(&mut results[idx].occurrences, &label, line, dep.role);
                    }
                } else {
                    let mut occurrences = Vec::new();
                    if let Some(line) = occ_line {
                        push_occurrence(&mut occurrences, &label, line, dep.role);
                    }
                    seen_pairs.insert(pair_key, results.len());
                    results.push(OpenWindowLinkDto {
                        source_uri: src_obj.uri.clone(),
                        target_uri: target_obj.uri.clone(),
                        direction: direction.to_string(),
                        label,
                        edge_kind,
                        anchor_range,
                        occurrences,
                    });
                }
            }

            // Emit structural parent -> member links when both are open (anchoring to member rows via anchor_range: None).
            let mut push_structural_link = |target_uri: &str, target_lower: &str, label: String| {
                if src_lower == target_lower {
                    return;
                }
                let Some(direction) = match_direction(&src_obj.uri, target_uri) else {
                    return;
                };
                let pair_key = format!("{}->{}", src_lower, target_lower);
                if let std::collections::hash_map::Entry::Vacant(e) = seen_pairs.entry(pair_key) {
                    e.insert(results.len());
                    results.push(OpenWindowLinkDto {
                        source_uri: src_obj.uri.clone(),
                        target_uri: target_uri.to_string(),
                        direction: direction.to_string(),
                        label,
                        edge_kind: "call".to_string(),
                        anchor_range: None,
                        occurrences: Vec::new(),
                    });
                }
            };

            for member in &src_obj.members {
                let member_lower = member.uri.to_ascii_lowercase();
                if open_set.contains(&member_lower) {
                    push_structural_link(&member.uri, &member_lower, member.name.clone());
                } else {
                    // If the intermediate Property card is closed, link parent POU/FB directly to open Get/Set accessors.
                    for grand in &member.members {
                        let grand_lower = grand.uri.to_ascii_lowercase();
                        if open_set.contains(&grand_lower) {
                            push_structural_link(
                                &grand.uri,
                                &grand_lower,
                                format!("{}.{}", member.name, grand.name),
                            );
                        }
                    }
                }
            }
        }

        for link in &mut results {
            sort_occurrences(&mut link.occurrences);
        }

        results
    }

    pub fn find_references(
        &self,
        uri: &str,
        line: isize,
        character: isize,
    ) -> Vec<ReferenceMatchDto> {
        let mut matches = Vec::new();
        let mut target_type: Option<ReferenceTarget<'_>> = None;

        if let Some(src_obj) = self.get_by_uri(uri) {
            if line >= 0 && character >= 0 {
                if let Some(chain) =
                    find_dotted_chain_at(&src_obj.virtual_text, line as usize, character as usize)
                {
                    if !chain.segments.is_empty() {
                        target_type = self.resolve_reference_target(src_obj, &chain);
                    } else {
                        target_type = Some(ReferenceTarget::Symbol(src_obj));
                    }
                } else {
                    target_type = Some(ReferenceTarget::Symbol(src_obj));
                }
            } else {
                target_type = Some(ReferenceTarget::Symbol(src_obj));
            }
        }

        match target_type {
            Some(ReferenceTarget::Symbol(target)) => {
                let mut seen_keys = HashSet::new();
                for candidate in &self.symbols {
                    if candidate.uri.eq_ignore_ascii_case(&target.uri) {
                        continue;
                    }
                    let lines = split_lines(&candidate.virtual_text);
                    let mut cand_outline: Option<OutlineSymbolDto> = None;
                    for dep in self.resolve_dependencies(candidate, false) {
                        if !dep.target.uri.eq_ignore_ascii_case(&target.uri) {
                            continue;
                        }
                        let match_line = dep.anchor_range.map(|r| r[0].line).unwrap_or(0);
                        let dedup = format!(
                            "{}:{}:{}",
                            candidate.uri.to_ascii_lowercase(),
                            match_line,
                            dep.label.to_ascii_lowercase()
                        );
                        if !seen_keys.insert(dedup) {
                            continue;
                        }
                        let snippet = lines
                            .get(match_line)
                            .map(|s| s.trim().to_string())
                            .unwrap_or_else(|| candidate.qualified_name.clone());
                        let outline = cand_outline
                            .get_or_insert_with(|| self.build_symbol_outline(candidate))
                            .clone();
                        matches.push(ReferenceMatchDto {
                            caller_uri: candidate.uri.clone(),
                            caller_name: candidate.qualified_name.clone(),
                            caller_kind: candidate.kind.format_kind().to_string(),
                            file_path: candidate.file_path.to_string_lossy().into_owned(),
                            line: match_line + 1,
                            physical_line: candidate.line_map.physical_line_1based(match_line),
                            snippet,
                            target_uri: target.uri.clone(),
                            anchor_range: dep.anchor_range,
                            caller_outline: Some(outline),
                        });
                    }
                }
            }
            Some(ReferenceTarget::Variable {
                var_name,
                owner,
                decl_range,
            }) => {
                let mut seen_keys = HashSet::new();
                let mut outline_cache: HashMap<String, OutlineSymbolDto> = HashMap::new();
                let mut push_var_match = |cand: &PlcSymbolIr,
                                          start_line: usize,
                                          start_col: usize,
                                          end_line: usize,
                                          end_col: usize| {
                    let cand_key = cand.uri.to_ascii_lowercase();
                    let dedup = format!("{}:{}:{}", cand_key, start_line, start_col);
                    if !seen_keys.insert(dedup) {
                        return;
                    }
                    let lines = split_lines(&cand.virtual_text);
                    let snippet = lines
                        .get(start_line)
                        .map(|s| s.trim().to_string())
                        .unwrap_or_else(|| cand.qualified_name.clone());
                    let outline = outline_cache
                        .entry(cand_key)
                        .or_insert_with(|| self.build_symbol_outline(cand))
                        .clone();
                    matches.push(ReferenceMatchDto {
                        caller_uri: cand.uri.clone(),
                        caller_name: cand.qualified_name.clone(),
                        caller_kind: cand.kind.format_kind().to_string(),
                        file_path: cand.file_path.to_string_lossy().into_owned(),
                        line: start_line + 1,
                        physical_line: cand.line_map.physical_line_1based(start_line),
                        snippet,
                        target_uri: owner.uri.clone(),
                        anchor_range: Some([
                            SourcePosition::new(start_line, start_col),
                            SourcePosition::new(end_line, end_col),
                        ]),
                        caller_outline: Some(outline),
                    });
                };

                if let Some([start, end]) = decl_range {
                    push_var_match(owner, start.line, start.character, end.line, end.character);
                }

                for candidate in &self.symbols {
                    let cand_root = self.get_enclosing_root(candidate);
                    for occ in candidate
                        .declaration_chains
                        .iter()
                        .filter(|_| owner.kind == PlcObjectKind::Gvl)
                        .chain(candidate.implementation_chains.iter())
                    {
                        for (s, (seg, tok)) in occ
                            .segments
                            .iter()
                            .zip(occ.segment_tokens.iter())
                            .enumerate()
                        {
                            if !seg.eq_ignore_ascii_case(&var_name) {
                                continue;
                            }
                            let is_match = if s == 0 {
                                if owner.kind == PlcObjectKind::Gvl {
                                    self.find_variable_in_hierarchy(
                                        candidate,
                                        Some(cand_root),
                                        &var_name,
                                    )
                                    .is_none()
                                        && self
                                            .get_unqualified_global_owner(&var_name)
                                            .map(|o| o.uri.eq_ignore_ascii_case(&owner.uri))
                                            .unwrap_or(false)
                                } else if owner.parent_qualified_name.is_some() {
                                    candidate.uri.eq_ignore_ascii_case(&owner.uri)
                                } else if owner.kind != PlcObjectKind::Struct
                                    && owner.kind != PlcObjectKind::Union
                                {
                                    self.is_in_inheritance_hierarchy(cand_root, owner)
                                        && self
                                            .find_variable_in_hierarchy(
                                                candidate,
                                                Some(cand_root),
                                                &var_name,
                                            )
                                            .map(|(_, o)| o.uri.eq_ignore_ascii_case(&owner.uri))
                                            .unwrap_or(false)
                                } else {
                                    false
                                }
                            } else {
                                self.resolve_chain_step(candidate, &occ.segments, s - 1)
                                    .and_then(|step| step.as_symbol_target())
                                    .and_then(|prefix_type| {
                                        self.find_variable_in_hierarchy(
                                            prefix_type,
                                            Some(prefix_type),
                                            &var_name,
                                        )
                                    })
                                    .map(|(_, o)| o.uri.eq_ignore_ascii_case(&owner.uri))
                                    .unwrap_or(false)
                            };

                            if is_match {
                                push_var_match(
                                    candidate,
                                    tok.start_line,
                                    tok.start_col,
                                    tok.end_line,
                                    tok.end_col,
                                );
                            }
                        }
                    }
                }
            }
            None => {}
        }

        matches.sort_by(|a, b| {
            a.caller_name
                .to_ascii_lowercase()
                .cmp(&b.caller_name.to_ascii_lowercase())
                .then_with(|| a.line.cmp(&b.line))
        });
        matches
    }

    fn is_in_inheritance_hierarchy(&self, sub: &PlcSymbolIr, ancestor: &PlcSymbolIr) -> bool {
        let mut queue = VecDeque::new();
        let mut visited = HashSet::new();
        queue.push_back(sub);
        while let Some(obj) = queue.pop_front() {
            if obj.uri.eq_ignore_ascii_case(&ancestor.uri) {
                return true;
            }
            if !visited.insert(obj.qualified_name.to_ascii_lowercase()) {
                continue;
            }
            for ext in &obj.extends_types {
                if let Some(base) = self.get_by_name(ext) {
                    queue.push_back(base);
                }
            }
        }
        false
    }

    fn resolve_reference_target<'a>(
        &'a self,
        src_obj: &'a PlcSymbolIr,
        chain: &DottedChainMatch,
    ) -> Option<ReferenceTarget<'a>> {
        let first = chain.segments.first()?;
        let target_idx = chain.selected_segment_index.min(chain.segments.len() - 1);
        let enclosing_root = self.get_enclosing_root(src_obj);

        let Some(first_step) = self.resolve_first_segment(src_obj, enclosing_root, first) else {
            return Some(ReferenceTarget::Variable {
                var_name: chain.segments[target_idx].clone(),
                owner: enclosing_root,
                decl_range: None,
            });
        };

        let step = if target_idx == 0 {
            first_step
        } else {
            self.advance_chain_step(first_step, &chain.segments, target_idx)?
        };

        match step {
            ResolvedChainStep::SelfRef(s)
            | ResolvedChainStep::SuperRef(s)
            | ResolvedChainStep::Member(s)
            | ResolvedChainStep::DirectSymbol(s)
            | ResolvedChainStep::EnumLiteral(s) => Some(ReferenceTarget::Symbol(s)),
            ResolvedChainStep::SuperUnresolved => None,
            ResolvedChainStep::Variable {
                var_decl, owner, ..
            }
            | ResolvedChainStep::Field {
                var_decl, owner, ..
            } => Some(ReferenceTarget::Variable {
                var_name: var_decl.name.clone(),
                owner,
                decl_range: Some([
                    SourcePosition::new(var_decl.line, var_decl.start_col),
                    SourcePosition::new(var_decl.line, var_decl.end_col),
                ]),
            }),
            ResolvedChainStep::UnqualifiedGlobal {
                gvl_owner,
                var_decl,
                ..
            } => Some(ReferenceTarget::Variable {
                var_name: var_decl
                    .map(|v| v.name.clone())
                    .unwrap_or_else(|| first.clone()),
                owner: gvl_owner,
                decl_range: var_decl.map(|v| {
                    [
                        SourcePosition::new(v.line, v.start_col),
                        SourcePosition::new(v.line, v.end_col),
                    ]
                }),
            }),
        }
    }
}

impl Default for Workspace {
    fn default() -> Self {
        Self::new()
    }
}

fn set_git_status_recursive(obj: &mut PlcSymbolIr, status: GitChangeKind) {
    obj.git_status = status;
    for m in &mut obj.members {
        set_git_status_recursive(m, status);
    }
}

fn set_explicit_compile_recursive(obj: &mut PlcSymbolIr, is_explicit: bool) {
    obj.is_explicit_compile = is_explicit;
    for m in &mut obj.members {
        set_explicit_compile_recursive(m, is_explicit);
    }
}

fn collect_git_status_recursive(obj: &PlcSymbolIr, map: &mut HashMap<String, GitChangeKind>) {
    map.insert(obj.uri.to_ascii_lowercase(), obj.git_status);
    for m in &obj.members {
        collect_git_status_recursive(m, map);
    }
}

fn is_known_bracket_tag(tag: &str) -> bool {
    matches!(
        tag.trim().to_ascii_lowercase().as_str(),
        "meth"
            | "method"
            | "prop"
            | "property"
            | "act"
            | "action"
            | "trans"
            | "transition"
            | "get"
            | "set"
            | "pou"
            | "fb"
            | "prg"
            | "fun"
            | "fc"
            | "itf"
            | "dut"
            | "gvl"
            | "st"
            | "fbd"
            | "ld"
            | "sfc"
            | "cfc"
            | "read only"
            | "design"
            | "online"
    )
}

fn normalize_member_hint(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }

    // Strip trailing dirty marker(s) added by VS/TcXaeShell tabs, e.g. "MoveAbs*" or "MoveAbs *"
    s = s.trim_end_matches(|c: char| c == '*' || c.is_whitespace());
    if s.eq_ignore_ascii_case("TwinCAT Source Code Visualizer") {
        return None;
    }

    // Handle bracket suffixes carefully:
    //   "General_Init [METH]"      -> "General_Init" (known TwinCAT tag)
    //   "General_Init [Read Only]" -> "General_Init" (known VS tag)
    //   "FB_Axis.TcPOU [MoveAbs]"  -> "MoveAbs"      (before '[' is filename, inside is member)
    if let (Some(open), Some(close)) = (s.rfind('['), s.rfind(']')) {
        if close > open {
            let before = s[..open]
                .trim()
                .trim_end_matches(|c: char| c == '*' || c.is_whitespace());
            let inside = s[open + 1..close].trim();
            let inside_is_tag = is_known_bracket_tag(inside);
            let before_is_file = before.is_empty()
                || [".tcpou", ".tcio", ".tcdut", ".tcgvl", ".tcmeth", ".tcact", ".tcprop"]
                    .iter()
                    .any(|ext| before.to_ascii_lowercase().ends_with(ext));

            if !inside_is_tag && before_is_file && !inside.is_empty() {
                s = inside;
            } else if !before.is_empty() {
                s = before;
            }
        }
    }

    // Strip trailing parenthetical kind label like "MoveAbs (METHOD)", "Act_Reset (ACTION)"
    if let Some(paren) = s.rfind('(') {
        if s.ends_with(')') {
            let before = s[..paren].trim();
            if !before.is_empty() {
                s = before;
            }
        }
    }

    // Strip leading "file://" or URI prefix if accidentally passed
    let cleaned = s
        .trim()
        .trim_end_matches(|c: char| c == '*' || c.is_whitespace());
    if cleaned.is_empty() || is_known_bracket_tag(cleaned) {
        return None;
    }

    // Strip known TwinCAT file extension if someone passed a filename
    for ext in [".tcpou", ".tcio", ".tcdut", ".tcgvl", ".tcmeth", ".tcact", ".tcprop"] {
        if cleaned.len() > ext.len() && cleaned.to_ascii_lowercase().ends_with(ext) {
            return Some(cleaned[..cleaned.len() - ext.len()].to_string());
        }
    }

    Some(cleaned.to_string())
}

fn collect_uris_recursive(obj: &PlcSymbolIr) -> Vec<String> {
    let mut out = vec![obj.uri.clone()];
    for m in &obj.members {
        out.extend(collect_uris_recursive(m));
    }
    out
}

fn get_heading_display_text(obj: &PlcSymbolIr, lines: &[&str]) -> String {
    if lines.is_empty() {
        return obj.name.clone();
    }

    let tokens = tokenize(&obj.virtual_text);
    let header_non_trivia: Vec<_> = tokens
        .iter()
        .filter(|t| {
            t.start_line <= obj.header_end_line
                && !matches!(t.kind, StTokenKind::Comment | StTokenKind::Pragma)
        })
        .collect();

    let decl_tok = header_non_trivia
        .iter()
        .copied()
        .find(|t| {
            t.kind == StTokenKind::Keyword
                && matches!(
                    t.text.to_ascii_uppercase().as_str(),
                    "FUNCTION_BLOCK"
                        | "PROGRAM"
                        | "FUNCTION"
                        | "INTERFACE"
                        | "TYPE"
                        | "VAR_GLOBAL"
                        | "METHOD"
                        | "PROPERTY"
                        | "ACTION"
                        | "TRANSITION"
                        | "GET"
                        | "SET"
                )
        })
        .or_else(|| header_non_trivia.first().copied());

    let Some(first) = decl_tok else {
        return obj.name.clone();
    };

    let target_line = first.start_line;
    let Some(raw_line) = lines.get(target_line) else {
        return obj.name.clone();
    };

    let line_utf16: Vec<u16> = raw_line.encode_utf16().collect();
    let mut masked = vec![false; line_utf16.len()];
    for tok in &tokens {
        if !matches!(tok.kind, StTokenKind::Comment | StTokenKind::Pragma) {
            continue;
        }
        if tok.end_line < target_line || tok.start_line > target_line {
            continue;
        }
        let col_start = if tok.start_line < target_line {
            0
        } else {
            tok.start_col.min(line_utf16.len())
        };
        let col_end = if tok.end_line > target_line {
            line_utf16.len()
        } else {
            tok.end_col.min(line_utf16.len())
        };
        for m in masked.iter_mut().take(col_end).skip(col_start) {
            *m = true;
        }
    }

    let mut kept_utf16 = Vec::with_capacity(line_utf16.len());
    let mut prev_space = false;
    for (idx, &code_unit) in line_utf16.iter().enumerate() {
        if masked[idx] {
            if !prev_space && !kept_utf16.is_empty() {
                kept_utf16.push(b' ' as u16);
                prev_space = true;
            }
            continue;
        }
        let ch_is_ws = code_unit == b' ' as u16 || code_unit == b'\t' as u16;
        if ch_is_ws {
            if !prev_space && !kept_utf16.is_empty() {
                kept_utf16.push(b' ' as u16);
                prev_space = true;
            }
        } else {
            kept_utf16.push(code_unit);
            prev_space = false;
        }
    }

    let mut cleaned = String::from_utf16_lossy(&kept_utf16).trim().to_string();
    if matches!(
        obj.kind,
        PlcObjectKind::Struct | PlcObjectKind::Enum | PlcObjectKind::Union | PlcObjectKind::Alias
    ) {
        cleaned = cleaned
            .trim_end_matches(|c: char| c == ':' || c.is_whitespace())
            .to_string();
    }
    if cleaned.is_empty() {
        obj.name.clone()
    } else {
        cleaned
    }
}

fn occurrence_role_priority(role: &str) -> u8 {
    match role {
        "inherit" => 4,
        "decl" => 3,
        "call" => 2,
        _ => 1,
    }
}

fn push_occurrence(
    occurrences: &mut Vec<EdgeOccurrenceDto>,
    label: &str,
    anchor_line: usize,
    role: &str,
) {
    if let Some(existing) = occurrences
        .iter_mut()
        .find(|o| o.anchor_line == anchor_line && o.label.eq_ignore_ascii_case(label))
    {
        if occurrence_role_priority(role) > occurrence_role_priority(&existing.role) {
            existing.role = role.to_string();
            existing.label = label.to_string();
        }
        return;
    }
    occurrences.push(EdgeOccurrenceDto {
        label: label.to_string(),
        anchor_line,
        role: role.to_string(),
    });
}

fn sort_occurrences(occurrences: &mut [EdgeOccurrenceDto]) {
    occurrences.sort_by(|a, b| {
        a.anchor_line
            .cmp(&b.anchor_line)
            .then_with(|| {
                occurrence_role_priority(&b.role).cmp(&occurrence_role_priority(&a.role))
            })
            .then_with(|| a.label.to_ascii_lowercase().cmp(&b.label.to_ascii_lowercase()))
    });
}

fn edge_kind_priority(kind: &str) -> u8 {
    match kind {
        "extends" => 4,
        "implements" => 3,
        "gvlWrite" => 2,
        _ => 1,
    }
}

fn find_identifier_range_in_header(
    obj: &PlcSymbolIr,
    identifier: &str,
) -> Option<[SourcePosition; 2]> {
    let want_parts: Vec<&str> = identifier.split('.').filter(|s| !s.is_empty()).collect();
    if want_parts.is_empty() {
        return None;
    }

    let tokens = tokenize(&obj.virtual_text);
    let header_tokens: Vec<_> = tokens
        .iter()
        .filter(|t| {
            t.start_line <= obj.header_end_line
                && !matches!(t.kind, StTokenKind::Comment | StTokenKind::Pragma)
        })
        .collect();

    // First prefer exact match immediately following EXTENDS / IMPLEMENTS (handles `FB_CylinderDiag EXTENDS FB_Cylinder`)
    let mut in_inheritance_clause = false;
    for i in 0..header_tokens.len() {
        let tok = header_tokens[i];
        if tok.kind == StTokenKind::Keyword {
            in_inheritance_clause = tok.text.eq_ignore_ascii_case("EXTENDS")
                || tok.text.eq_ignore_ascii_case("IMPLEMENTS");
            continue;
        }
        if !in_inheritance_clause {
            continue;
        }
        if let Some(range) = match_dotted_tokens(&header_tokens, i, &want_parts) {
            return Some(range);
        }
    }

    // Fallback: whole-token match anywhere inside the non-comment header
    for i in 0..header_tokens.len() {
        if let Some(range) = match_dotted_tokens(&header_tokens, i, &want_parts) {
            return Some(range);
        }
    }

    None
}

fn match_dotted_tokens(
    tokens: &[&crate::st::lexer::StToken],
    start: usize,
    want_parts: &[&str],
) -> Option<[SourcePosition; 2]> {
    let mut idx = start;
    for (p_idx, part) in want_parts.iter().enumerate() {
        if p_idx > 0 {
            if idx >= tokens.len() || tokens[idx].kind != StTokenKind::Dot {
                return None;
            }
            idx += 1;
        }
        if idx >= tokens.len() || !tokens[idx].text.eq_ignore_ascii_case(part) {
            return None;
        }
        idx += 1;
    }
    let first = tokens[start];
    let last = tokens[idx - 1];
    Some([
        SourcePosition::new(first.start_line, first.start_col),
        SourcePosition::new(last.end_line, last.end_col),
    ])
}
