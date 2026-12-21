use crate::adapters::{PlcObjectKind, PlcSymbolIr, PlcVariable};
use crate::semantic::models::{DeclaredInDto, VariableInspectionDto};
use crate::semantic::workspace::{ResolvedChainStep, Workspace};
use crate::st::parser::find_dotted_chain_at;

pub fn inspect_variable(
    workspace: &Workspace,
    uri: &str,
    line: usize,
    character: usize,
) -> Option<VariableInspectionDto> {
    let source_obj = workspace.get_by_uri(uri)?;
    let chain = find_dotted_chain_at(&source_obj.virtual_text, line, character)?;
    if chain.segments.is_empty() {
        return None;
    }

    let target_idx = chain.selected_segment_index.min(chain.segments.len() - 1);
    let enclosing_root = workspace.get_enclosing_root(source_obj);
    let target_seg = &chain.segments[target_idx];
    let step = workspace.resolve_chain_step(source_obj, &chain.segments, target_idx)?;

    match step {
        ResolvedChainStep::SelfRef(root) => Some(build_symbol_inspection(
            "THIS",
            &root.qualified_name,
            "Self Reference (THIS^)",
            root,
            Some(root),
        )),
        ResolvedChainStep::SuperRef(base) => Some(build_symbol_inspection(
            "SUPER",
            &base.qualified_name,
            "Base Reference (SUPER^)",
            base,
            Some(base),
        )),
        ResolvedChainStep::SuperUnresolved => None,
        ResolvedChainStep::Variable {
            var_decl,
            owner,
            type_target,
        } => {
            let scope = format_variable_scope(var_decl, owner, source_obj, enclosing_root);
            Some(build_var_inspection(var_decl, &scope, owner, type_target))
        }
        ResolvedChainStep::Member(member) => {
            let scope = if target_idx == 0 {
                member
                    .parent_qualified_name
                    .as_deref()
                    .map(|p| format!("Member of {}", p))
                    .unwrap_or_else(|| member.kind.format_kind().to_string())
            } else {
                member
                    .parent_qualified_name
                    .as_deref()
                    .map(|p| format!("{} of {}", member.kind.format_kind(), p))
                    .unwrap_or_else(|| member.kind.format_kind().to_string())
            };
            Some(build_symbol_inspection(
                &member.name,
                member.kind.format_kind(),
                &scope,
                member,
                Some(member),
            ))
        }
        ResolvedChainStep::DirectSymbol(direct) => Some(build_symbol_inspection(
            &direct.name,
            direct.kind.format_kind(),
            direct.kind.format_kind(),
            direct,
            Some(direct),
        )),
        ResolvedChainStep::UnqualifiedGlobal {
            gvl_owner,
            var_decl,
            type_target,
        } => {
            if let Some(v) = var_decl {
                let scope = format!("VAR_GLOBAL (Unqualified from {})", gvl_owner.name);
                Some(build_var_inspection(v, &scope, gvl_owner, type_target))
            } else {
                Some(build_symbol_inspection(
                    target_seg,
                    "VAR_GLOBAL",
                    &format!("VAR_GLOBAL ({})", gvl_owner.name),
                    gvl_owner,
                    Some(gvl_owner),
                ))
            }
        }
        ResolvedChainStep::EnumLiteral(enum_owner) => Some(build_symbol_inspection(
            target_seg,
            &enum_owner.name,
            &format!("ENUM Literal ({})", enum_owner.name),
            enum_owner,
            Some(enum_owner),
        )),
        ResolvedChainStep::Field {
            container,
            var_decl,
            owner,
            type_target,
        } => {
            let scope = if container.kind == PlcObjectKind::Struct {
                format!("STRUCT Field ({})", owner.qualified_name)
            } else if container.kind == PlcObjectKind::Union {
                format!("UNION Field ({})", owner.qualified_name)
            } else if container.kind == PlcObjectKind::Gvl {
                format!("VAR_GLOBAL ({})", owner.qualified_name)
            } else if !owner.uri.eq_ignore_ascii_case(&container.uri) {
                format!("{} (Inherited from {})", var_decl.section, owner.qualified_name)
            } else {
                format!("{} (Member of {})", var_decl.section, owner.qualified_name)
            };
            Some(build_var_inspection(var_decl, &scope, owner, type_target))
        }
    }
}

fn format_variable_scope(
    var_decl: &PlcVariable,
    owner: &PlcSymbolIr,
    source_obj: &PlcSymbolIr,
    enclosing_root: &PlcSymbolIr,
) -> String {
    if owner.uri.eq_ignore_ascii_case(&source_obj.uri) {
        var_decl.section.clone()
    } else if owner.uri.eq_ignore_ascii_case(&enclosing_root.uri) {
        format!("{} (Member of {})", var_decl.section, owner.qualified_name)
    } else {
        format!("{} (Inherited from {})", var_decl.section, owner.qualified_name)
    }
}

fn build_var_inspection(
    var_decl: &PlcVariable,
    scope: &str,
    owner: &PlcSymbolIr,
    type_target: Option<&PlcSymbolIr>,
) -> VariableInspectionDto {
    let type_display = if var_decl.raw_type_text.is_empty() {
        var_decl.type_name.clone()
    } else {
        var_decl.raw_type_text.clone()
    };

    VariableInspectionDto {
        name: var_decl.name.clone(),
        type_name: type_display,
        initial_value: var_decl.initial_value.clone(),
        scope: scope.to_string(),
        declared_in: DeclaredInDto {
            qualified_name: owner.qualified_name.clone(),
            uri: owner.uri.clone(),
            line: var_decl.line + 1,
            physical_line: owner.line_map.physical_line_1based(var_decl.line),
        },
        doc_comment: var_decl.doc_comment.clone(),
        type_target_uri: type_target.map(|t| t.uri.clone()),
        is_navigable: type_target.is_some(),
    }
}

fn build_symbol_inspection(
    name: &str,
    type_name: &str,
    scope: &str,
    declared_owner: &PlcSymbolIr,
    nav_target: Option<&PlcSymbolIr>,
) -> VariableInspectionDto {
    VariableInspectionDto {
        name: name.to_string(),
        type_name: type_name.to_string(),
        initial_value: None,
        scope: scope.to_string(),
        declared_in: DeclaredInDto {
            qualified_name: declared_owner.qualified_name.clone(),
            uri: declared_owner.uri.clone(),
            line: declared_owner.header_end_line + 1,
            physical_line: declared_owner
                .line_map
                .physical_line_1based(declared_owner.header_end_line),
        },
        doc_comment: None,
        type_target_uri: nav_target.map(|t| t.uri.clone()),
        is_navigable: nav_target.is_some(),
    }
}
