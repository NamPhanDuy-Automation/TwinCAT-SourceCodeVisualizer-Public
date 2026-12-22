use crate::adapters::LineRange;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourcePosition {
    pub line: usize,
    pub character: usize,
}

impl SourcePosition {
    pub fn new(line: usize, character: usize) -> Self {
        Self { line, character }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineAttributeDto {
    pub uri: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition_range: Option<[SourcePosition; 2]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub usage_lines: Vec<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "CLASS_TYPE")]
pub enum OutlinePartDto {
    Text(OutlineTextPartBodyDto),
    Symbol(Box<OutlineSymbolDto>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineTextPartBodyDto {
    pub language: String,
    pub uri: String,
    pub display_text: String,
    pub display_text_range: Option<[SourcePosition; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineSymbolDto {
    #[serde(rename = "CLASS_TYPE")]
    pub class_type: String,
    pub language: String,
    pub uri: String,
    pub display_text: String,
    pub display_text_range: Option<[SourcePosition; 2]>,
    pub kind: String,
    pub attributes: Vec<OutlineAttributeDto>,
    pub parts: Vec<OutlinePartDto>,
    pub var_ranges: Vec<LineRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_status: Option<String>,
    pub physical_file_path: String,
    pub declaration_physical_start_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineFileDto {
    #[serde(rename = "CLASS_TYPE")]
    pub class_type: String,
    pub language: String,
    pub uri: String,
    pub display_text: String,
    pub parts: Vec<OutlineSymbolDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GvlAccessRecord {
    pub gvl_name: String,
    pub symbol_name: String,
    pub is_write: bool,
    pub usage_lines: Vec<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdgeOccurrenceDto {
    pub label: String,
    pub anchor_line: usize,
    /// `"decl" | "call" | "access" | "inherit"`
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoExpandEdgeDto {
    pub source_uri: String,
    pub target_uri: String,
    pub label: String,
    pub edge_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_range: Option<[SourcePosition; 2]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub occurrences: Vec<EdgeOccurrenceDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoExpandGraphDto {
    pub root_uri: String,
    pub nodes: Vec<OutlineSymbolDto>,
    pub edges: Vec<AutoExpandEdgeDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWindowLinkDto {
    pub source_uri: String,
    pub target_uri: String,
    pub direction: String,
    pub label: String,
    pub edge_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_range: Option<[SourcePosition; 2]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub occurrences: Vec<EdgeOccurrenceDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceMatchDto {
    pub caller_uri: String,
    pub caller_name: String,
    pub caller_kind: String,
    pub file_path: String,
    pub line: usize,
    pub physical_line: usize,
    pub snippet: String,
    pub target_uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_range: Option<[SourcePosition; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_outline: Option<OutlineSymbolDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredInDto {
    pub qualified_name: String,
    pub uri: String,
    pub line: usize,
    pub physical_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariableInspectionDto {
    pub name: String,
    pub type_name: String,
    pub initial_value: Option<String>,
    pub scope: String,
    pub declared_in: DeclaredInDto,
    pub doc_comment: Option<String>,
    pub type_target_uri: Option<String>,
    pub is_navigable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceObjectSummaryDto {
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub uri: String,
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_qualified_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadWorkspaceResultDto {
    pub root_count: usize,
    pub git_changed_count: usize,
    pub objects: Vec<WorkspaceObjectSummaryDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectsUpdatedNotificationDto {
    /// Every symbol URI (roots and nested members) re-parsed from the synced files.
    pub changed_uris: Vec<String>,
    /// URIs of deleted files plus members that disappeared from a re-parsed file.
    pub removed_uris: Vec<String>,
    /// Fresh outlines for every entry in `changed_uris` (roots and members).
    pub outlines: Vec<OutlineSymbolDto>,
    pub git_statuses: HashMap<String, String>,
    /// Normalized physical paths that were re-parsed successfully.
    pub changed_files: Vec<String>,
    /// Paths whose XML could not be parsed; the last good index is kept for them.
    pub failed_files: Vec<String>,
    /// Short Status Bar text, e.g. `Synced: FB_Machine`.
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveDefinitionResultDto {
    pub status: String, // "ok" | "cancelled" | "not_found"
    pub outlines: Vec<OutlineSymbolDto>,
}
