import type {
  AutoExpandGraphDto,
  LoadWorkspaceResultDto,
  OpenWindowLinkDto,
  OutlineFileDto,
  OutlineSymbolDto,
  ReferenceMatchDto,
  ResolveDefinitionResultDto,
  ResolveParentResultDto,
  VariableInspectionDto
} from "../types.ts";

const makeSymbol = (
  name: string,
  kind: string,
  uri: string,
  decl: string,
  impl: string,
  opts: Partial<OutlineSymbolDto> = {}
): OutlineSymbolDto => {
  const declLines = decl ? decl.split("\n") : [];
  const implLines = impl ? impl.split("\n") : [];
  const implStart = declLines.length;
  const totalLines = declLines.length + implLines.length;
  const parts: OutlineSymbolDto["parts"] = [];

  if (decl) {
    parts.push({
      CLASS_TYPE: "Text",
      language: "iecst",
      uri,
      displayText: decl,
      displayTextRange: [
        { line: 0, character: 0 },
        { line: Math.max(0, declLines.length - 1), character: (declLines.at(-1) ?? "").length }
      ]
    });
  }

  if (opts.parts) {
    parts.push(...opts.parts);
  }

  if (impl) {
    parts.push({
      CLASS_TYPE: "Text",
      language: "iecst",
      uri,
      displayText: impl,
      displayTextRange: [
        { line: implStart, character: 0 },
        { line: Math.max(implStart, totalLines - 1), character: (implLines.at(-1) ?? "").length }
      ]
    });
  }

  return {
    CLASS_TYPE: "Symbol",
    language: "iecst",
    uri,
    displayText: name,
    displayTextRange: [{ line: 0, character: 0 }, { line: 0, character: name.length }],
    kind,
    attributes: opts.attributes ?? [],
    parts,
    varRanges: opts.varRanges ?? [],
    gitStatus: opts.gitStatus,
    physicalFilePath: opts.physicalFilePath ?? `C:\\TwinCAT\\SamplePlc\\${name}.TcPOU`,
    declarationPhysicalStartLine: 6
  };
};

const memberRow = (uri: string, label: string, kind: string): OutlineSymbolDto => ({
  CLASS_TYPE: "Symbol",
  language: "iecst",
  uri,
  displayText: label,
  displayTextRange: [{ line: 0, character: 0 }, { line: 0, character: label.length }],
  kind,
  attributes: [],
  parts: [],
  varRanges: [],
  physicalFilePath: uri,
  declarationPhysicalStartLine: 1
});

const URI = {
  MAIN: "file:///C:/TwinCAT/SamplePlc/POUs/MAIN.TcPOU",
  FB_AXIS: "file:///C:/TwinCAT/SamplePlc/POUs/FB_Axis.TcPOU",
  MOVE_ABS: "file:///C:/TwinCAT/SamplePlc/POUs/FB_Axis.TcPOU#MoveAbs",
  FB_BASE: "file:///C:/TwinCAT/SamplePlc/POUs/FB_BaseAxis.TcPOU",
  ENABLE: "file:///C:/TwinCAT/SamplePlc/POUs/FB_BaseAxis.TcPOU#Enable",
  I_AXIS: "file:///C:/TwinCAT/SamplePlc/POUs/I_Axis.TcIO",
  ST_CFG: "file:///C:/TwinCAT/SamplePlc/DUTs/ST_AxisConfig.TcDUT",
  E_STATE: "file:///C:/TwinCAT/SamplePlc/DUTs/E_AxisState.TcDUT",
  GVL_IO: "file:///C:/TwinCAT/SamplePlc/GVLs/GVL_IO.TcGVL",
  PROJ: "file:///C:/TwinCAT/SamplePlc/SamplePlc.plcproj"
};

const SYMBOLS: Record<string, OutlineSymbolDto> = {
  [URI.MAIN]: makeSymbol(
    "MAIN",
    "Program",
    URI.MAIN,
    `PROGRAM MAIN\nVAR\n    /// Primary servo axis controller\n    fbAxis : FB_Axis;\n    stCfg  : ST_AxisConfig;\nEND_VAR`,
    `IF NOT GVL_IO.bEmergencyStop THEN\n    GVL_IO.bRunLight := TRUE;\n    fbAxis.Enable(bEnable := TRUE);\n    fbAxis.MoveAbs(fPos := stCfg.fTargetPos);\nEND_IF`,
    {
      gitStatus: "Modified",
      varRanges: [{ startLine: 1, endLine: 5 }],
      attributes: [
        { uri: URI.MAIN, kind: "GIT: Modified" },
        { uri: URI.GVL_IO, kind: "GVL Read: GVL_IO.bEmergencyStop", definitionRange: [{ line: 0, character: 0 }, { line: 0, character: 0 }] },
        { uri: URI.GVL_IO, kind: "GVL Write: GVL_IO.bRunLight", definitionRange: [{ line: 0, character: 0 }, { line: 0, character: 0 }] }
      ]
    }
  ),
  [URI.FB_AXIS]: makeSymbol(
    "FB_Axis",
    "Function Block",
    URI.FB_AXIS,
    `{attribute 'call_after_init'}\nFUNCTION_BLOCK FB_Axis EXTENDS FB_BaseAxis IMPLEMENTS I_Axis\nVAR_INPUT\n    stConfig : ST_AxisConfig; // Axis configuration\nEND_VAR\nVAR\n    _fActualPos : LREAL := 0.0; (* Current position *)\n    eState : E_AxisState := E_AxisState.Idle;\n    eStateRequested : E_AxisState;\nEND_VAR`,
    `(* Cyclic axis update *)\n_fActualPos := stConfig.fTargetPos;\nIF _bEnabled THEN\n    eState := eStateRequested;\nEND_IF`,
    {
      varRanges: [
        { startLine: 2, endLine: 4 },
        { startLine: 5, endLine: 9 }
      ],
      parts: [memberRow(URI.MOVE_ABS, "[M] METHOD PUBLIC MoveAbs : BOOL", "Method")],
      attributes: [
        { uri: URI.FB_BASE, kind: "EXTENDS FB_BaseAxis", definitionRange: [{ line: 0, character: 0 }, { line: 0, character: 0 }] },
        { uri: URI.I_AXIS, kind: "IMPLEMENTS I_Axis", definitionRange: [{ line: 0, character: 0 }, { line: 0, character: 0 }] },
        { uri: URI.FB_AXIS, kind: "{attribute 'call_after_init'}" }
      ]
    }
  ),
  [URI.MOVE_ABS]: makeSymbol(
    "FB_Axis.MoveAbs",
    "Method",
    URI.MOVE_ABS,
    `METHOD PUBLIC MoveAbs : BOOL\nVAR_INPUT\n    fPos : LREAL; // Target position input\nEND_VAR`,
    `// Move to absolute position\n_fActualPos := fPos;\nMoveAbs := TRUE;`,
    {
      gitStatus: "Untracked",
      varRanges: [{ startLine: 1, endLine: 3 }],
      attributes: [
        { uri: URI.MOVE_ABS, kind: "GIT: Untracked" }
      ]
    }
  ),
  [URI.FB_BASE]: makeSymbol(
    "FB_BaseAxis",
    "Function Block",
    URI.FB_BASE,
    `FUNCTION_BLOCK FB_BaseAxis\nVAR\n    /// Base enable latch\n    _bEnabled : BOOL := FALSE;\nEND_VAR`,
    ``,
    {
      varRanges: [{ startLine: 1, endLine: 4 }],
      parts: [memberRow(URI.ENABLE, "[M] METHOD PUBLIC Enable : BOOL", "Method")]
    }
  ),
  [URI.ENABLE]: makeSymbol(
    "FB_BaseAxis.Enable",
    "Method",
    URI.ENABLE,
    `METHOD PUBLIC Enable : BOOL\nVAR_INPUT\n    bEnable : BOOL;\nEND_VAR`,
    `_bEnabled := bEnable;\nEnable := _bEnabled;`,
    { varRanges: [{ startLine: 1, endLine: 3 }] }
  ),
  [URI.I_AXIS]: makeSymbol(
    "I_Axis",
    "Interface",
    URI.I_AXIS,
    `INTERFACE I_Axis`,
    ``,
    { parts: [memberRow(URI.MOVE_ABS, "[M] METHOD MoveAbs : BOOL", "Method")] }
  ),
  [URI.ST_CFG]: makeSymbol(
    "ST_AxisConfig",
    "Struct",
    URI.ST_CFG,
    `TYPE ST_AxisConfig :\nSTRUCT\n    fTargetPos : LREAL := 100.0; // Target setpoint in mm\n    fVelocity  : LREAL := 50.0;\nEND_STRUCT\nEND_TYPE`,
    ``
  ),
  [URI.E_STATE]: makeSymbol(
    "E_AxisState",
    "Enum",
    URI.E_STATE,
    `{attribute 'qualified_only'}\nTYPE E_AxisState :\n(\n    Idle := 0,\n    Moving := 1,\n    Error := 99\n);\nEND_TYPE`,
    ``
  ),
  [URI.GVL_IO]: makeSymbol(
    "GVL_IO",
    "GVL",
    URI.GVL_IO,
    `{attribute 'qualified_only'}\nVAR_GLOBAL\n    bEmergencyStop AT %I* : BOOL; // Hardwired E-Stop input\n    bRunLight      AT %Q* : BOOL := FALSE;\nEND_VAR`,
    ``,
    { varRanges: [{ startLine: 1, endLine: 4 }] }
  )
};

const ROOT_URIS = [URI.MAIN, URI.FB_AXIS, URI.FB_BASE, URI.I_AXIS, URI.ST_CFG, URI.E_STATE, URI.GVL_IO];
const PARENT_BY_URI: Record<string, string> = {
  [URI.MOVE_ABS]: "FB_Axis",
  [URI.ENABLE]: "FB_BaseAxis"
};

function findByNameOrUri(uriOrName: string): OutlineSymbolDto | undefined {
  if (SYMBOLS[uriOrName]) return SYMBOLS[uriOrName];
  const lower = uriOrName.toLowerCase();
  return Object.values(SYMBOLS).find(
    (s) => s.uri.toLowerCase() === lower || s.displayText.toLowerCase() === lower
  );
}

function tokenAt(outline: OutlineSymbolDto, line: number, character: number): string | null {
  const full = outline.parts
    .filter((p) => p.CLASS_TYPE === "Text")
    .map((p) => p.displayText)
    .join("\n");
  const rawLine = full.split("\n")[line];
  if (!rawLine) return null;
  let s = character;
  let e = character;
  while (s > 0 && /[A-Za-z0-9_.]/.test(rawLine[s - 1])) s--;
  while (e < rawLine.length && /[A-Za-z0-9_]/.test(rawLine[e])) e++;
  return rawLine.slice(s, e) || null;
}

const MAIN_ANCHOR_SHIFT: Record<string, number> = {};

function shiftAnchor(edge: OpenWindowLinkDto): OpenWindowLinkDto {
  const shift = MAIN_ANCHOR_SHIFT[edge.sourceUri.toLowerCase()] ?? 0;
  if (!shift || !edge.anchorRange) return edge;
  return {
    ...edge,
    anchorRange: [
      { line: edge.anchorRange[0].line + shift, character: edge.anchorRange[0].character },
      { line: edge.anchorRange[1].line + shift, character: edge.anchorRange[1].character }
    ]
  };
}

export function simulateMockSaveInsertLines(
  nameOrUri = "MAIN",
  lineCount = 3
): { outline: OutlineSymbolDto; shiftedLines: number } | null {
  const sym = findByNameOrUri(nameOrUri);
  if (!sym) return null;
  const textParts = sym.parts.filter((p) => p.CLASS_TYPE === "Text");
  const implPart = textParts.length > 1 ? textParts[textParts.length - 1] : null;
  const n = Math.max(1, Math.min(20, Math.round(lineCount)));
  const inserted = Array.from({ length: n }, (_, i) => `    // Saved edit line ${i + 1}`).join("\n");

  if (implPart) {
    const marker = "    fbAxis.MoveAbs(";
    if (implPart.displayText.includes(marker)) {
      implPart.displayText = implPart.displayText.replace(marker, `${inserted}\n${marker}`);
    } else {
      implPart.displayText = `${inserted}\n${implPart.displayText}`;
    }
    const key = sym.uri.toLowerCase();
    MAIN_ANCHOR_SHIFT[key] = (MAIN_ANCHOR_SHIFT[key] ?? 0) + n;
  }

  return { outline: structuredClone(sym), shiftedLines: n };
}

export function handleMockRpc(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "workspace/load": {
      const result: LoadWorkspaceResultDto = {
        rootCount: ROOT_URIS.length,
        gitChangedCount: 1,
        workspaceName: "SamplePlc.sln (Mock)",
        workspacePath: "C:\\TwinCAT\\SamplePlc\\SamplePlc.sln",
        objects: Object.values(SYMBOLS).map((s) => {
          const parentQualifiedName = PARENT_BY_URI[s.uri];
          const shortName = parentQualifiedName
            ? s.displayText.slice(parentQualifiedName.length + 1)
            : s.displayText;
          return {
            name: shortName,
            qualifiedName: s.displayText,
            kind: s.kind,
            uri: s.uri,
            filePath: s.physicalFilePath,
            gitStatus: s.gitStatus,
            ...(parentQualifiedName ? { parentQualifiedName } : {})
          };
        })
      };
      return result;
    }
    case "workspace/getOverview": {
      const ov: OutlineFileDto = {
        CLASS_TYPE: "File",
        language: "iecst",
        uri: URI.PROJ,
        displayText: "SamplePlc.plcproj",
        parts: ROOT_URIS.map((u) => {
          const s = SYMBOLS[u];
          return memberRow(s.uri, `[${s.kind === "Function Block" ? "FB" : s.kind.slice(0, 3).toUpperCase()}] ${s.displayText}`, s.kind);
        })
      };
      return ov;
    }
    case "symbol/getOutline":
      return findByNameOrUri(String(params.uriOrName ?? "")) ?? null;
    case "symbol/resolveDefinition": {
      const uri = String(params.uri ?? "");
      const line = Number(params.line ?? 0);
      const ch = Number(params.character ?? 0);
      if (line === 0 && ch === 0 && SYMBOLS[uri]) {
        return { status: "ok", outlines: [SYMBOLS[uri]] } satisfies ResolveDefinitionResultDto;
      }
      const src = SYMBOLS[uri];
      const chain = src ? tokenAt(src, line, ch) ?? "" : "";
      const seg = chain.split(".").at(-1)?.toLowerCase() ?? "";
      let target: OutlineSymbolDto | undefined;
      if (seg === "fbaxis" || seg === "fb_axis") target = SYMBOLS[URI.FB_AXIS];
      else if (seg === "moveabs") target = SYMBOLS[URI.MOVE_ABS];
      else if (seg === "enable") target = SYMBOLS[URI.ENABLE];
      else if (seg === "gvl_io" || seg === "bemergencystop" || seg === "brunlight") target = SYMBOLS[URI.GVL_IO];
      else if (seg === "stcfg" || seg === "stconfig" || seg === "st_axisconfig" || seg === "ftargetpos") target = SYMBOLS[URI.ST_CFG];
      else if (seg === "fb_baseaxis" || seg === "_benabled") target = SYMBOLS[URI.FB_BASE];
      else if (seg === "i_axis") target = SYMBOLS[URI.I_AXIS];
      else if (seg === "e_axisstate" || seg === "estate" || seg === "estaterequested" || seg === "idle" || seg === "moving") target = SYMBOLS[URI.E_STATE];

      if (!target) return { status: "not_found", outlines: [] } satisfies ResolveDefinitionResultDto;
      if (target.uri === uri) return { status: "cancelled", outlines: [] } satisfies ResolveDefinitionResultDto;
      return { status: "ok", outlines: [target] } satisfies ResolveDefinitionResultDto;
    }
    case "symbol/resolveParent": {
      const uri = String(params.uri ?? "");
      if (uri === URI.MOVE_ABS) return { kind: "symbol", outline: SYMBOLS[URI.FB_AXIS] } satisfies ResolveParentResultDto;
      if (uri === URI.ENABLE) return { kind: "symbol", outline: SYMBOLS[URI.FB_BASE] } satisfies ResolveParentResultDto;
      if (uri === URI.PROJ || !findByNameOrUri(uri)) return null;
      return { kind: "file", outline: handleMockRpc("workspace/getOverview", {}) as OutlineFileDto } satisfies ResolveParentResultDto;
    }
    case "symbol/inspectVariable": {
      const uri = String(params.uri ?? "");
      const line = Number(params.line ?? 0);
      const ch = Number(params.character ?? 0);
      const src = SYMBOLS[uri];
      if (!src) return null;
      const chain = (tokenAt(src, line, ch) ?? "").toLowerCase();
      const seg = chain.split(".").at(-1) ?? "";
      if (seg === "fbaxis") {
        return {
          name: "fbAxis",
          typeName: "FB_Axis",
          initialValue: null,
          scope: "VAR",
          declaredIn: { qualifiedName: "MAIN", uri: URI.MAIN, line: 4, physicalLine: 9 },
          docComment: "Primary servo axis controller",
          typeTargetUri: URI.FB_AXIS,
          isNavigable: true
        } satisfies VariableInspectionDto;
      }
      if (seg === "ftargetpos") {
        return {
          name: "fTargetPos",
          typeName: "LREAL",
          initialValue: "100.0",
          scope: "STRUCT Field (ST_AxisConfig)",
          declaredIn: { qualifiedName: "ST_AxisConfig", uri: URI.ST_CFG, line: 3, physicalLine: 8 },
          docComment: "Target setpoint in mm",
          typeTargetUri: null,
          isNavigable: false
        } satisfies VariableInspectionDto;
      }
      if (seg === "bemergencystop") {
        return {
          name: "bEmergencyStop",
          typeName: "BOOL",
          initialValue: null,
          scope: "VAR_GLOBAL (GVL_IO)",
          declaredIn: { qualifiedName: "GVL_IO", uri: URI.GVL_IO, line: 3, physicalLine: 8 },
          docComment: "Hardwired E-Stop input",
          typeTargetUri: null,
          isNavigable: false
        } satisfies VariableInspectionDto;
      }
      if (seg === "brunlight") {
        return {
          name: "bRunLight",
          typeName: "BOOL",
          initialValue: "FALSE",
          scope: "VAR_GLOBAL (GVL_IO)",
          declaredIn: { qualifiedName: "GVL_IO", uri: URI.GVL_IO, line: 4, physicalLine: 9 },
          docComment: null,
          typeTargetUri: null,
          isNavigable: false
        } satisfies VariableInspectionDto;
      }
      if (seg === "_benabled") {
        return {
          name: "_bEnabled",
          typeName: "BOOL",
          initialValue: "FALSE",
          scope: "VAR (Inherited from FB_BaseAxis)",
          declaredIn: { qualifiedName: "FB_BaseAxis", uri: URI.FB_BASE, line: 4, physicalLine: 9 },
          docComment: "Base enable latch",
          typeTargetUri: null,
          isNavigable: false
        } satisfies VariableInspectionDto;
      }
      if (seg === "fpos") {
        return {
          name: "fPos",
          typeName: "LREAL",
          initialValue: null,
          scope: "VAR_INPUT",
          declaredIn: { qualifiedName: "FB_Axis.MoveAbs", uri: URI.MOVE_ABS, line: 3, physicalLine: 45 },
          docComment: "Target position input",
          typeTargetUri: null,
          isNavigable: false
        } satisfies VariableInspectionDto;
      }
      return null;
    }
    case "graph/autoExpand": {
      const depth = Number(params.depth ?? 1);
      const root = findByNameOrUri(String(params.uriOrName ?? ""));
      if (!root) return null;
      if (root.uri === URI.MAIN) {
        const nodes = [SYMBOLS[URI.MAIN], SYMBOLS[URI.FB_AXIS], SYMBOLS[URI.ST_CFG], SYMBOLS[URI.GVL_IO], SYMBOLS[URI.MOVE_ABS]];
        const edges: AutoExpandGraphDto["edges"] = [
          { sourceUri: URI.MAIN, targetUri: URI.FB_AXIS, label: "fbAxis", edgeKind: "call", anchorRange: [{ line: 3, character: 4 }, { line: 3, character: 10 }], occurrences: [{ label: "fbAxis", anchorLine: 3, role: "decl" }, { label: "fbAxis.Enable", anchorLine: 8, role: "call" }] },
          { sourceUri: URI.MAIN, targetUri: URI.ST_CFG, label: "stCfg", edgeKind: "call", anchorRange: [{ line: 4, character: 4 }, { line: 4, character: 9 }], occurrences: [{ label: "stCfg", anchorLine: 4, role: "decl" }] },
          { sourceUri: URI.MAIN, targetUri: URI.GVL_IO, label: "GVL_IO.bRunLight", edgeKind: "gvlWrite", anchorRange: [{ line: 7, character: 11 }, { line: 7, character: 20 }], occurrences: [{ label: "GVL_IO.bEmergencyStop", anchorLine: 6, role: "access" }, { label: "GVL_IO.bRunLight", anchorLine: 7, role: "access" }] },
          { sourceUri: URI.MAIN, targetUri: URI.MOVE_ABS, label: "fbAxis.MoveAbs", edgeKind: "call", anchorRange: [{ line: 9, character: 11 }, { line: 9, character: 18 }], occurrences: [{ label: "fbAxis.MoveAbs", anchorLine: 9, role: "call" }] }
        ];
        if (depth >= 2) {
          nodes.push(SYMBOLS[URI.FB_BASE], SYMBOLS[URI.I_AXIS], SYMBOLS[URI.E_STATE]);
          edges.push(
            { sourceUri: URI.FB_AXIS, targetUri: URI.FB_BASE, label: "EXTENDS", edgeKind: "extends", anchorRange: [{ line: 1, character: 31 }, { line: 1, character: 42 }], occurrences: [{ label: "EXTENDS", anchorLine: 1, role: "inherit" }] },
            { sourceUri: URI.FB_AXIS, targetUri: URI.I_AXIS, label: "IMPLEMENTS", edgeKind: "implements", anchorRange: [{ line: 1, character: 54 }, { line: 1, character: 60 }], occurrences: [{ label: "IMPLEMENTS", anchorLine: 1, role: "inherit" }] },
            {
              sourceUri: URI.FB_AXIS,
              targetUri: URI.E_STATE,
              label: "eState",
              edgeKind: "call",
              anchorRange: [{ line: 7, character: 4 }, { line: 7, character: 10 }],
              occurrences: [
                { label: "eState", anchorLine: 7, role: "decl" },
                { label: "eStateRequested", anchorLine: 8, role: "decl" }
              ]
            }
          );
        }
        return { rootUri: root.uri, nodes, edges } satisfies AutoExpandGraphDto;
      }
      if (root.uri === URI.FB_AXIS) {
        const nodes = [SYMBOLS[URI.FB_AXIS], SYMBOLS[URI.FB_BASE], SYMBOLS[URI.I_AXIS], SYMBOLS[URI.ST_CFG], SYMBOLS[URI.E_STATE]];
        const edges: AutoExpandGraphDto["edges"] = [
          { sourceUri: URI.FB_AXIS, targetUri: URI.FB_BASE, label: "EXTENDS", edgeKind: "extends", anchorRange: [{ line: 1, character: 31 }, { line: 1, character: 42 }], occurrences: [{ label: "EXTENDS", anchorLine: 1, role: "inherit" }] },
          { sourceUri: URI.FB_AXIS, targetUri: URI.I_AXIS, label: "IMPLEMENTS", edgeKind: "implements", anchorRange: [{ line: 1, character: 54 }, { line: 1, character: 60 }], occurrences: [{ label: "IMPLEMENTS", anchorLine: 1, role: "inherit" }] },
          { sourceUri: URI.FB_AXIS, targetUri: URI.ST_CFG, label: "stConfig", edgeKind: "call", anchorRange: [{ line: 3, character: 4 }, { line: 3, character: 12 }], occurrences: [{ label: "stConfig", anchorLine: 3, role: "decl" }] },
          {
            sourceUri: URI.FB_AXIS,
            targetUri: URI.E_STATE,
            label: "eState",
            edgeKind: "call",
            anchorRange: [{ line: 7, character: 4 }, { line: 7, character: 10 }],
            occurrences: [
              { label: "eState", anchorLine: 7, role: "decl" },
              { label: "eStateRequested", anchorLine: 8, role: "decl" }
            ]
          }
        ];
        return { rootUri: root.uri, nodes, edges } satisfies AutoExpandGraphDto;
      }
      return { rootUri: root.uri, nodes: [root], edges: [] } satisfies AutoExpandGraphDto;
    }
    case "graph/linkOpenWindows": {
      const open = new Set(((params.openUris as string[]) ?? []).map((s) => s.toLowerCase()));
      const focus = params.focusUri ? String(params.focusUri).toLowerCase() : null;
      const mode = String(params.mode ?? "both");
      const all: OpenWindowLinkDto[] = [
        { sourceUri: URI.MAIN, targetUri: URI.FB_AXIS, direction: "outgoing", label: "fbAxis", edgeKind: "call", anchorRange: [{ line: 3, character: 4 }, { line: 3, character: 10 }], occurrences: [{ label: "fbAxis", anchorLine: 3, role: "decl" }, { label: "fbAxis.Enable", anchorLine: 8, role: "call" }] },
        { sourceUri: URI.MAIN, targetUri: URI.ST_CFG, direction: "outgoing", label: "stCfg", edgeKind: "call", anchorRange: [{ line: 4, character: 4 }, { line: 4, character: 9 }], occurrences: [{ label: "stCfg", anchorLine: 4, role: "decl" }] },
        { sourceUri: URI.MAIN, targetUri: URI.GVL_IO, direction: "outgoing", label: "GVL_IO.bRunLight", edgeKind: "gvlWrite", anchorRange: [{ line: 7, character: 4 }, { line: 7, character: 10 }], occurrences: [{ label: "GVL_IO.bEmergencyStop", anchorLine: 6, role: "access" }, { label: "GVL_IO.bRunLight", anchorLine: 7, role: "access" }] },
        { sourceUri: URI.MAIN, targetUri: URI.MOVE_ABS, direction: "outgoing", label: "fbAxis.MoveAbs", edgeKind: "call", anchorRange: [{ line: 9, character: 11 }, { line: 9, character: 18 }], occurrences: [{ label: "fbAxis.MoveAbs", anchorLine: 9, role: "call" }] },
        { sourceUri: URI.FB_AXIS, targetUri: URI.FB_BASE, direction: "outgoing", label: "EXTENDS", edgeKind: "extends", anchorRange: [{ line: 1, character: 31 }, { line: 1, character: 42 }], occurrences: [{ label: "EXTENDS", anchorLine: 1, role: "inherit" }] },
        { sourceUri: URI.FB_AXIS, targetUri: URI.I_AXIS, direction: "outgoing", label: "IMPLEMENTS", edgeKind: "implements", anchorRange: [{ line: 1, character: 54 }, { line: 1, character: 60 }], occurrences: [{ label: "IMPLEMENTS", anchorLine: 1, role: "inherit" }] },
        { sourceUri: URI.FB_AXIS, targetUri: URI.ST_CFG, direction: "outgoing", label: "stConfig", edgeKind: "call", anchorRange: [{ line: 3, character: 4 }, { line: 3, character: 12 }], occurrences: [{ label: "stConfig", anchorLine: 3, role: "decl" }] },
        {
          sourceUri: URI.FB_AXIS,
          targetUri: URI.E_STATE,
          direction: "outgoing",
          label: "eState",
          edgeKind: "call",
          anchorRange: [{ line: 7, character: 4 }, { line: 7, character: 10 }],
          occurrences: [
            { label: "eState", anchorLine: 7, role: "decl" },
            { label: "eStateRequested", anchorLine: 8, role: "decl" }
          ]
        }
      ];
      return all
        .filter((l) => open.has(l.sourceUri.toLowerCase()) && open.has(l.targetUri.toLowerCase()))
        .filter((l) => {
          if (!focus) return true;
          if (mode === "outgoing") return l.sourceUri.toLowerCase() === focus;
          if (mode === "incoming") return l.targetUri.toLowerCase() === focus;
          return l.sourceUri.toLowerCase() === focus || l.targetUri.toLowerCase() === focus;
        })
        .map((l) =>
          shiftAnchor({
            ...l,
            direction: focus && l.targetUri.toLowerCase() === focus ? "incoming" : "outgoing"
          })
        );
    }
    case "symbol/findReferences": {
      let uri = String(params.uri ?? "");
      const line = Number(params.line ?? -1);
      const ch = Number(params.character ?? -1);
      if (line >= 0 && ch >= 0 && SYMBOLS[uri]) {
        const res = handleMockRpc("symbol/resolveDefinition", { uri, line, character: ch }) as ResolveDefinitionResultDto;
        if (res.status === "ok" && res.outlines[0]) {
          uri = res.outlines[0].uri;
        }
      }
      const matches: ReferenceMatchDto[] = [];
      if (uri === URI.GVL_IO || uri === URI.MOVE_ABS || uri === URI.FB_AXIS || uri === URI.ST_CFG) {
        matches.push({
          callerUri: URI.MAIN,
          callerName: "MAIN",
          callerKind: "Program",
          filePath: SYMBOLS[URI.MAIN].physicalFilePath,
          line: 10,
          physicalLine: 19,
          snippet: "fbAxis.MoveAbs(fPos := stCfg.fTargetPos);",
          targetUri: uri,
          anchorRange: [{ line: 9, character: 11 }, { line: 9, character: 18 }],
          callerOutline: SYMBOLS[URI.MAIN]
        });
      }
      if (uri === URI.ST_CFG) {
        matches.push({
          callerUri: URI.FB_AXIS,
          callerName: "FB_Axis",
          callerKind: "Function Block",
          filePath: SYMBOLS[URI.FB_AXIS].physicalFilePath,
          line: 4,
          physicalLine: 9,
          snippet: "stConfig : ST_AxisConfig; // Axis configuration",
          targetUri: uri,
          anchorRange: [{ line: 3, character: 4 }, { line: 3, character: 12 }],
          callerOutline: SYMBOLS[URI.FB_AXIS]
        });
      }
      return matches;
    }
    case "workspace/getSummary":
      return handleMockRpc("workspace/load", { path: "mock" });
    case "workspace/reload": {
      const summary = handleMockRpc("workspace/load", { path: "mock" }) as LoadWorkspaceResultDto;
      const gitStatuses = handleMockRpc("git/refresh", {}) as Record<string, string>;
      return { summary, objectsUpdated: null, gitStatuses };
    }
    case "git/refresh":
      return { [URI.MAIN]: "Modified" };
    default:
      return null;
  }
}
