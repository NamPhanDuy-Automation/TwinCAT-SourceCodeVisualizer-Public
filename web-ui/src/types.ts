export interface SourcePosition {
  line: number;
  character: number;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface OutlineAttributeDto {
  uri: string;
  kind: string;
  definitionRange?: [SourcePosition, SourcePosition];
  usageLines?: number[];
}

export interface OutlineTextPartDto {
  CLASS_TYPE: "Text";
  language: string;
  uri: string;
  displayText: string;
  displayTextRange?: [SourcePosition, SourcePosition] | null;
}

export type OutlinePartDto = OutlineTextPartDto | OutlineSymbolDto;

export interface OutlineSymbolDto {
  CLASS_TYPE: "Symbol";
  language: string;
  uri: string;
  displayText: string;
  displayTextRange?: [SourcePosition, SourcePosition] | null;
  kind: string;
  attributes: OutlineAttributeDto[];
  parts: OutlinePartDto[];
  varRanges: LineRange[];
  gitStatus?: string;
  physicalFilePath: string;
  declarationPhysicalStartLine: number;
}

export interface OutlineFileDto {
  CLASS_TYPE: "File";
  language: string;
  uri: string;
  displayText: string;
  parts: OutlineSymbolDto[];
}

export type EdgeOccurrenceRole = "decl" | "call" | "access" | "inherit";

export interface EdgeOccurrenceDto {
  label: string;
  anchorLine: number;
  role: EdgeOccurrenceRole;
}

export interface AutoExpandEdgeDto {
  sourceUri: string;
  targetUri: string;
  label: string;
  edgeKind: string;
  anchorRange?: [SourcePosition, SourcePosition];
  occurrences?: EdgeOccurrenceDto[];
}

export interface AutoExpandGraphDto {
  rootUri: string;
  nodes: OutlineSymbolDto[];
  edges: AutoExpandEdgeDto[];
}

export interface OpenWindowLinkDto {
  sourceUri: string;
  targetUri: string;
  direction: "outgoing" | "incoming";
  label: string;
  edgeKind: string;
  anchorRange?: [SourcePosition, SourcePosition];
  occurrences?: EdgeOccurrenceDto[];
}

export interface ReferenceMatchDto {
  callerUri: string;
  callerName: string;
  callerKind: string;
  filePath: string;
  line: number;
  physicalLine: number;
  snippet: string;
  targetUri: string;
  anchorRange?: [SourcePosition, SourcePosition];
  callerOutline?: OutlineSymbolDto;
}

export interface DeclaredInDto {
  qualifiedName: string;
  uri: string;
  line: number;
  physicalLine: number;
}

export interface VariableInspectionDto {
  name: string;
  typeName: string;
  initialValue?: string | null;
  scope: string;
  declaredIn: DeclaredInDto;
  docComment?: string | null;
  typeTargetUri?: string | null;
  isNavigable: boolean;
}

export interface WorkspaceObjectSummaryDto {
  name: string;
  qualifiedName: string;
  kind: string;
  uri: string;
  filePath: string;
  gitStatus?: string;
  parentQualifiedName?: string;
}

export interface LoadWorkspaceResultDto {
  rootCount: number;
  gitChangedCount: number;
  objects: WorkspaceObjectSummaryDto[];
  workspaceName?: string;
  workspacePath?: string;
}

export interface DirtyStateChangedNotificationDto {
  dirtyFiles?: string[];
  dirtyObjectIds?: string[];
}

export interface ObjectsUpdatedNotificationDto {
  changedUris: string[];
  removedUris: string[];
  outlines: OutlineSymbolDto[];
  gitStatuses: Record<string, string>;
  changedFiles?: string[];
  failedFiles?: string[];
  summary?: string;
}

export interface ResolveDefinitionResultDto {
  status: "ok" | "cancelled" | "not_found";
  outlines: OutlineSymbolDto[];
}

export type ResolveParentResultDto =
  | { kind: "symbol"; outline: OutlineSymbolDto }
  | { kind: "file"; outline: OutlineFileDto }
  | null;

export type EdgeStyleMode = "smoothstep" | "bezier";
export type EdgeKind = "outgoing" | "incoming" | "extends" | "implements" | "gvlWrite" | "call";

export interface CanvasEdgeModel {
  id: string;
  sourceUri: string;
  targetUri: string;
  label: string;
  edgeKind: EdgeKind;
  anchorLine?: number;
  extra?: boolean;
  manualOffset?: number;
  occurrences?: EdgeOccurrenceDto[];
  explicitAnchor?: boolean;
}

export interface CanvasV2Node {
  uri: string;
  qualifiedName: string;
  kind: "symbol" | "file";
  x: number;
  y: number;
  width: number;
  height?: number;
  varCollapsed: boolean;
  commentsHidden: boolean;
  showGvl?: boolean;
}

export interface CanvasV2Edge {
  sourceUri: string;
  targetUri: string;
  label: string;
  edgeKind: EdgeKind;
  anchorLine?: number;
  extra?: boolean;
  manualOffset?: number;
}

export interface CanvasV2File {
  format: "twincat-visualizer-canvas";
  version: 2;
  viewport: {
    x: number;
    y: number;
    zoom: number;
  };
  edgeStyle: EdgeStyleMode;
  groupRefs?: boolean;
  nodes: CanvasV2Node[];
  edges: CanvasV2Edge[];
}
