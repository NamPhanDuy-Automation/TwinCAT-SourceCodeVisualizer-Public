use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use tc_visualizer_core::adapters::tc3_xml::{normalize_text, parse_xml_content};
use tc_visualizer_core::adapters::{
    file_uri_to_path, normalize_path_key, path_to_file_uri, strip_verbatim_prefix, GitChangeKind,
    PlcObjectKind,
};
use tc_visualizer_core::git::parse_porcelain_z;
use tc_visualizer_core::rpc::RpcDispatcher;
use tc_visualizer_core::semantic::workspace::{ResolveDefinitionOutcome, Workspace};
use tc_visualizer_core::st::lexer::{tokenize, StTokenKind};
use tc_visualizer_core::watcher::sync_paths;

static TEST_COUNTER: AtomicUsize = AtomicUsize::new(1);

struct TempDirGuard {
    dir: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("{}_{}_{}", prefix, std::process::id(), id));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self { dir }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

// --- P1-10 #1: Line-ending normalization for bare \r ---
#[test]
fn p1_10_01_normalizes_bare_cr_in_tc3_xml_and_lexer() {
    let raw = "VAR\r    fPos : LREAL := 1.5;\rEND_VAR\r\n";
    let norm = normalize_text(raw);
    assert!(!norm.contains('\r'), "normalize_text left bare CR: {:?}", norm);

    let toks = tokenize(raw);
    let lreal = toks.iter().find(|t| t.text == "LREAL").expect("LREAL token");
    assert_eq!(lreal.start_line, 1);

    // Byte offsets must match normalized text (not raw CRLF/CR text)
    let xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<TcPlcObject Version=\"1.1.0.1\">\n  <POU Name=\"FB_CR\" Id=\"{10000000-0000-0000-0000-000000000001}\">\n    <Declaration><![CDATA[FUNCTION_BLOCK FB_CR\rVAR\r    sName : STRING(20) := 'abc';\rEND_VAR]]></Declaration>\n    <Implementation><ST><![CDATA[]]></ST></Implementation>\n  </POU>\n</TcPlcObject>\n";
    let sym = parse_xml_content(xml, Path::new("C:/proj/FB_CR.TcPOU")).expect("sym");
    assert!(!sym.virtual_text.contains('\r'));
    let s_name = sym.variables.iter().find(|v| v.name == "sName").expect("sName");
    assert_eq!(s_name.raw_type_text, "STRING(20)");
    assert_eq!(s_name.initial_value.as_deref(), Some("'abc'"));
}

// --- P1-10 #2: Empty VAR END_VAR must close var_ranges ---
#[test]
fn p1_10_02_empty_var_end_var_closes_var_range() {
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_EmptyVar" Id="{10000000-0000-0000-0000-000000000002}">
    <Declaration><![CDATA[FUNCTION_BLOCK FB_EmptyVar
VAR END_VAR
VAR_INPUT
    bGo : BOOL;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[]]></ST></Implementation>
  </POU>
</TcPlcObject>"#;
    let sym = parse_xml_content(xml, Path::new("C:/proj/FB_EmptyVar.TcPOU")).expect("sym");
    assert_eq!(sym.var_ranges.len(), 2, "expected 2 var_ranges, got {:?}", sym.var_ranges);
    assert_eq!(sym.var_ranges[0].start_line, 1);
    assert_eq!(sym.var_ranges[0].end_line, 1);
    assert_eq!(sym.var_ranges[1].start_line, 2);
    assert_eq!(sym.var_ranges[1].end_line, 4);
    let b_go = sym.variables.iter().find(|v| v.name == "bGo").expect("bGo");
    assert_eq!(b_go.section, "VAR_INPUT");
}

// --- P1-10 #3: Multiple interface inheritance INTERFACE I_C EXTENDS I_A, I_B ---
#[test]
fn p1_10_03_multiple_interface_extends_creates_edges_and_badges() {
    let tmp = TempDirGuard::new("TcVisP110_03");
    let itf_a = tmp.dir.join("I_A.TcIO");
    let itf_b = tmp.dir.join("I_B.TcIO");
    let itf_c = tmp.dir.join("I_C.TcIO");
    write_file(
        &itf_a,
        r#"<TcPlcObject><Itf Name="I_A"><Declaration><![CDATA[INTERFACE I_A]]></Declaration>
        <Method Name="DoA"><Declaration><![CDATA[METHOD DoA : BOOL]]></Declaration></Method></Itf></TcPlcObject>"#,
    );
    write_file(
        &itf_b,
        r#"<TcPlcObject><Itf Name="I_B"><Declaration><![CDATA[INTERFACE I_B]]></Declaration>
        <Method Name="DoB"><Declaration><![CDATA[METHOD DoB : BOOL]]></Declaration></Method></Itf></TcPlcObject>"#,
    );
    write_file(
        &itf_c,
        r#"<TcPlcObject><Itf Name="I_C"><Declaration><![CDATA[INTERFACE I_C EXTENDS I_A, I_B]]></Declaration></Itf></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let c = ws.get_by_name("I_C").expect("I_C");
    let outline = ws.build_symbol_outline(c);
    assert!(
        outline.attributes.iter().any(|a| a.kind == "EXTENDS I_A"),
        "missing EXTENDS I_A badge: {:?}",
        outline.attributes
    );
    assert!(
        outline.attributes.iter().any(|a| a.kind == "EXTENDS I_B"),
        "missing EXTENDS I_B badge: {:?}",
        outline.attributes
    );
    let expand = ws.build_auto_expand_graph("I_C", 1).expect("expand");
    let uri_a = ws.get_by_name("I_A").unwrap().uri.clone();
    let uri_b = ws.get_by_name("I_B").unwrap().uri.clone();
    assert!(expand.edges.iter().any(|e| e.target_uri == uri_a && e.edge_kind == "extends"));
    assert!(expand.edges.iter().any(|e| e.target_uri == uri_b && e.edge_kind == "extends"));
    assert!(ws.find_member_in_hierarchy(c, "DoB").is_some(), "should resolve member from second base interface I_B");
}

// --- P1-10 #4: String ending with '$' at EOL must not swallow newline ---
#[test]
fn p1_10_04_string_ending_with_dollar_before_newline_does_not_eat_next_line() {
    let code = "s := 'abc$\nx := 1;";
    let toks = tokenize(code);
    let x_tok = toks
        .iter()
        .find(|t| t.kind == StTokenKind::Identifier && t.text == "x")
        .expect("identifier x on line 1 must be tokenized separately");
    assert_eq!(x_tok.start_line, 1);
    assert_eq!(x_tok.start_col, 0);
}

// --- P1-10 #5: Keywords synced with iecst.ts + Keyword after dot ---
#[test]
fn p1_10_05_keywords_synced_and_keyword_allowed_after_dot() {
    for kw in ["__TRY", "__CATCH", "__FINALLY", "__ENDTRY", "THIS", "SUPER"] {
        let toks = tokenize(kw);
        assert_eq!(
            toks[0].kind,
            StTokenKind::Keyword,
            "expected '{}' to be tokenized as Keyword",
            kw
        );
    }

    let xml = r#"<TcPlcObject><POU Name="FB_KwDot">
      <Declaration><![CDATA[FUNCTION_BLOCK FB_KwDot EXTENDS MyLib.PROGRAM]]></Declaration>
      <Implementation><ST><![CDATA[]]></ST></Implementation>
    </POU></TcPlcObject>"#;
    let sym = parse_xml_content(xml, Path::new("C:/proj/FB_KwDot.TcPOU")).expect("sym");
    assert_eq!(sym.extends_type.as_deref(), Some("MyLib.PROGRAM"));
}

// --- P1-10 #6: GVL Read/Write shadowing, named call params, `=>` output arrow, unqualified struct gvlWrite ---
#[test]
fn p1_10_06_gvl_access_shadowing_call_params_output_arrow_and_unqualified_struct() {
    let tmp = TempDirGuard::new("TcVisP110_06");
    write_file(
        &tmp.dir.join("ST_Cfg.TcDUT"),
        r#"<TcPlcObject><DUT Name="ST_Cfg"><Declaration><![CDATA[TYPE ST_Cfg :
STRUCT
    fPos : LREAL;
END_STRUCT
END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("GVL_Unqual.TcGVL"),
        r#"<TcPlcObject><GVL Name="GVL_Unqual"><Declaration><![CDATA[VAR_GLOBAL
    bShared : BOOL;
    bOutFlag : BOOL;
    g_stCfg : ST_Cfg;
END_VAR]]></Declaration></GVL></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("GVL_IO.TcGVL"),
        r#"<TcPlcObject><GVL Name="GVL_IO"><Declaration><![CDATA[{attribute 'qualified_only'}
VAR_GLOBAL
    bLight : BOOL;
    bInSig : BOOL;
END_VAR]]></Declaration></GVL></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("FB_Callee.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_Callee"><Declaration><![CDATA[FUNCTION_BLOCK FB_Callee
VAR_INPUT
    bShared : BOOL;
    bIn : BOOL;
END_VAR
VAR_OUTPUT
    bOut : BOOL;
END_VAR]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("MAIN.TcPOU"),
        r#"<TcPlcObject><POU Name="MAIN"><Declaration><![CDATA[PROGRAM MAIN
VAR
    bShared : BOOL;
    fb : FB_Callee;
END_VAR]]></Declaration>
<Implementation><ST><![CDATA[bShared := TRUE;
fb(bShared := GVL_IO.bInSig, bOut => GVL_IO.bLight);
g_stCfg.fPos := 1.0;]]></ST></Implementation></POU></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let main = ws.get_by_name("MAIN").expect("MAIN");
    let accesses = ws.detect_gvl_accesses(main);

    // Local `bShared` shadows unqualified GVL_Unqual.bShared; named param `bShared :=` must not count either
    assert!(
        !accesses.iter().any(|a| a.gvl_name == "GVL_Unqual" && a.symbol_name == "bShared"),
        "local/param bShared must not be reported as GVL_Unqual access: {:?}",
        accesses
    );
    // RHS `GVL_IO.bInSig` is Read
    assert!(
        accesses.iter().any(|a| a.gvl_name == "GVL_IO" && a.symbol_name == "bInSig" && !a.is_write),
        "missing GVL_IO.bInSig read: {:?}",
        accesses
    );
    // Output arrow `=> GVL_IO.bLight` is Write
    assert!(
        accesses.iter().any(|a| a.gvl_name == "GVL_IO" && a.symbol_name == "bLight" && a.is_write),
        "missing GVL_IO.bLight write via =>: {:?}",
        accesses
    );
    // Unqualified struct write `g_stCfg.fPos := 1.0` produces gvlWrite badge & edge to GVL_Unqual
    assert!(
        accesses.iter().any(|a| a.gvl_name == "GVL_Unqual" && a.symbol_name == "g_stCfg" && a.is_write),
        "missing GVL_Unqual.g_stCfg write: {:?}",
        accesses
    );
    let gvl_unqual_uri = ws.get_by_name("GVL_Unqual").unwrap().uri.clone();
    let expand = ws.build_auto_expand_graph("MAIN", 1).expect("expand");
    assert!(
        expand.edges.iter().any(|e| e.target_uri == gvl_unqual_uri && e.edge_kind == "gvlWrite"),
        "autoExpand missing gvlWrite edge to GVL_Unqual: {:?}",
        expand.edges
    );
    let links = ws.compute_links_between_open_windows(&[main.uri.clone(), gvl_unqual_uri.clone()], None, "both");
    assert!(
        links.iter().any(|l| l.target_uri == gvl_unqual_uri && l.edge_kind == "gvlWrite"),
        "linkOpenWindows missing gvlWrite edge to GVL_Unqual: {:?}",
        links
    );
}

// --- P1-10 #7: find_identifier_range_in_header uses token matching ---
#[test]
fn p1_10_07_header_identifier_range_ignores_comments_and_substrings() {
    let tmp = TempDirGuard::new("TcVisP110_07");
    write_file(
        &tmp.dir.join("FB_Base.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_Base"><Declaration><![CDATA[FUNCTION_BLOCK FB_Base]]></Declaration></POU></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("FB_BaseEx.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_BaseEx"><Declaration><![CDATA[(* FB_Base in comment *)
FUNCTION_BLOCK FB_BaseEx EXTENDS FB_Base]]></Declaration></POU></TcPlcObject>"#,
    );
    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let child_uri = ws.get_by_name("FB_BaseEx").unwrap().uri.clone();
    let base_uri = ws.get_by_name("FB_Base").unwrap().uri.clone();
    let expand = ws.build_auto_expand_graph("FB_BaseEx", 1).unwrap();
    let edge = expand
        .edges
        .iter()
        .find(|e| e.source_uri == child_uri && e.target_uri == base_uri)
        .expect("EXTENDS edge");
    let anchor = edge.anchor_range.expect("anchor");
    assert_eq!(anchor[0].line, 1);
    assert_eq!(anchor[0].character, "FUNCTION_BLOCK FB_BaseEx EXTENDS ".len());
    // Double check F12 resolution on that anchor
    let res = ws.resolve_definition_at(&child_uri, 1, anchor[0].character + 1, -1, -1);
    assert!(matches!(res, ResolveDefinitionOutcome::Found(v) if v[0].display_text == "FB_Base"));
}

// --- P1-10 #8: index_enum_values handles nested parens ---
#[test]
fn p1_10_08_index_enum_values_handles_nested_parentheses() {
    let tmp = TempDirGuard::new("TcVisP110_08");
    write_file(
        &tmp.dir.join("E_Flags.TcDUT"),
        r#"<TcPlcObject><DUT Name="E_Flags"><Declaration><![CDATA[TYPE E_Flags :
(
    FlagA := SHL(1, 2),
    FlagB := 4
);
END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    assert_eq!(ws.get_by_name("E_Flags").unwrap().kind, PlcObjectKind::Enum);
    assert!(ws.get_enum_owner("FlagA").is_some());
    assert!(ws.get_enum_owner("FlagB").is_some(), "FlagB after SHL(1, 2) must be indexed");
    assert!(ws.get_enum_owner("E_Flags.FlagB").is_some());
}

// --- P1-10 #9: LineMap with leading whitespace before CDATA, empty PropertyGet/Set decl, synthetic Property ---
#[test]
fn p1_10_09_line_map_cdata_whitespace_property_get_set_and_summary() {
    let xml = concat!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n",           // line 1 (idx 0)
        "<TcPlcObject Version=\"1.1.0.1\">\n",                    // line 2 (idx 1)
        "  <POU Name=\"FB_Prop\">\n",                             // line 3 (idx 2)
        "    <Declaration>\n",                                    // line 4 (idx 3)
        "      <![CDATA[FUNCTION_BLOCK FB_Prop\n",                // line 5 (idx 4)
        "VAR\n",                                                  // line 6 (idx 5)
        "    _nVal : INT;\n",                                     // line 7 (idx 6)
        "END_VAR]]>\n",                                           // line 8 (idx 7)
        "    </Declaration>\n",                                   // line 9 (idx 8)
        "    <Property Name=\"Val\">\n",                          // line 10 (idx 9)
        "      <Declaration><![CDATA[PROPERTY Val : INT]]></Declaration>\n", // line 11 (idx 10)
        "      <Get Name=\"Get\">\n",                             // line 12 (idx 11)
        "        <Declaration><![CDATA[]]></Declaration>\n",      // line 13 (idx 12)
        "        <Implementation><ST><![CDATA[Val := _nVal;\n",   // line 14 (idx 13)
        "]]></ST></Implementation>\n",                            // line 15 (idx 14)
        "      </Get>\n",                                         // line 16 (idx 15)
        "      <Set Name=\"Set\">\n",                             // line 17 (idx 16)
        "        <Declaration><![CDATA[]]></Declaration>\n",      // line 18 (idx 17)
        "        <Implementation><ST><![CDATA[_nVal := Val;]]></ST></Implementation>\n", // line 19 (idx 18)
        "      </Set>\n",                                         // line 20 (idx 19)
        "    </Property>\n",                                      // line 21 (idx 20)
        "  </POU>\n",                                             // line 22 (idx 21)
        "</TcPlcObject>\n",                                       // line 23 (idx 22)
    );

    let sym = parse_xml_content(xml, Path::new("C:/proj/FB_Prop.TcPOU")).expect("sym");
    // Line 5 (1-based) is `FUNCTION_BLOCK FB_Prop`
    assert_eq!(sym.line_map.physical_line_1based(0), 5);
    assert_eq!(sym.line_map.physical_line_1based(2), 7);

    let prop = sym.members.iter().find(|m| m.name == "Val").expect("Val property");
    let get = prop.members.iter().find(|m| m.name == "Get").expect("Get");
    let set = prop.members.iter().find(|m| m.name == "Set").expect("Set");
    // Empty <Declaration> on Get/Set maps to <Get>/<Set> tag lines (12 and 17)
    assert_eq!(get.line_map.physical_line_1based(get.declaration_start_line), 12);
    assert_eq!(set.line_map.physical_line_1based(set.declaration_start_line), 17);

    // Synthetic Property summary lines map to actual physical lines of Get/Set bodies (14 and 19)
    let prop_impl_lines: Vec<&str> = prop.implementation_text.split('\n').collect();
    let get_line_offset = prop_impl_lines.iter().position(|l| l.contains("Val := _nVal;")).expect("get line");
    let set_line_offset = prop_impl_lines.iter().position(|l| l.contains("_nVal := Val;")).expect("set line");
    assert_eq!(
        prop.line_map.physical_line_1based(prop.implementation_start_line + get_line_offset),
        14
    );
    assert_eq!(
        prop.line_map.physical_line_1based(prop.implementation_start_line + set_line_offset),
        19
    );
}

// --- P1-03: workspace/unload & reject foreign file reload ---
#[test]
fn p1_03_workspace_unload_clears_state_and_rejects_foreign_file_reload() {
    let tmp_a = TempDirGuard::new("TcVisP103_A");
    let tmp_b = TempDirGuard::new("TcVisP103_B");
    let plcproj = tmp_a.dir.join("ProjA.plcproj");
    write_file(
        &plcproj,
        r#"<Project><ItemGroup><Compile Include="POUs\MAIN.TcPOU" /></ItemGroup></Project>"#,
    );
    write_file(
        &tmp_a.dir.join("POUs").join("MAIN.TcPOU"),
        r#"<TcPlcObject><POU Name="MAIN"><Declaration><![CDATA[PROGRAM MAIN]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );
    let foreign_file = tmp_b.dir.join("Foreign.TcPOU");
    write_file(
        &foreign_file,
        r#"<TcPlcObject><POU Name="Foreign"><Declaration><![CDATA[PROGRAM Foreign]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&plcproj);
    assert_eq!(ws.get_all_root_objects().len(), 1);
    // Foreign file outside project root_dir must be ignored (no unwrap_or(0))
    assert!(ws.reload_file(&foreign_file).is_empty());
    assert!(ws.get_by_name("Foreign").is_none());
    assert_eq!(ws.get_all_root_objects().len(), 1);

    // Prefix collision: ProjA2 must NOT match ProjA root_dir
    let tmp_a2 = PathBuf::from(format!("{}2", tmp_a.dir.to_string_lossy()));
    let prefix_collision_file = tmp_a2.join("POUs").join("Fake.TcPOU");
    write_file(
        &prefix_collision_file,
        r#"<TcPlcObject><POU Name="Fake"><Declaration><![CDATA[PROGRAM Fake]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );
    let reload_fake = ws.reload_file(&prefix_collision_file);
    let _ = fs::remove_dir_all(&tmp_a2);
    assert!(reload_fake.is_empty(), "ProjA2 must not match ProjA root_dir");

    // RPC workspace/unload drops watcher and resets workspace
    let dispatcher = RpcDispatcher::new(None);
    let load_req = json!({
        "jsonrpc": "2.0", "id": 1, "method": "workspace/load",
        "params": { "path": plcproj.to_string_lossy() }
    })
    .to_string();
    let load_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&load_req).unwrap()).unwrap();
    assert_eq!(load_resp["result"]["rootCount"], 1);

    let unload_req = json!({
        "jsonrpc": "2.0", "id": 2, "method": "workspace/unload",
        "params": {}
    })
    .to_string();
    let unload_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&unload_req).unwrap()).unwrap();
    assert_eq!(unload_resp["result"]["unloaded"], true);

    let overview_req = json!({
        "jsonrpc": "2.0", "id": 3, "method": "workspace/getOverview", "params": {}
    })
    .to_string();
    let overview_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&overview_req).unwrap()).unwrap();
    assert!(overview_resp["result"].is_null());
}

// --- P1-05: git porcelain -z with Vietnamese filenames, rename/copy skipping, and .plcproj member+removed URIs ---
#[test]
fn p1_05_git_porcelain_z_handles_vietnamese_and_rename_copy_records() {
    let repo = Path::new(r"C:\Temp\RepoTest");
    let mut map = HashMap::new();
    let mut raw = Vec::new();
    raw.extend_from_slice("M  POUs/Trạm_Điều_Khiển.TcPOU\0".as_bytes());
    raw.extend_from_slice("?? POUs/Mới.TcPOU\0".as_bytes());
    raw.extend_from_slice("R  POUs/NewName.TcPOU\0POUs/OldName.TcPOU\0".as_bytes());
    raw.extend_from_slice("C  POUs/Copied.TcPOU\0POUs/SrcCopy.TcPOU\0".as_bytes());
    raw.extend_from_slice("x\0".as_bytes()); // malformed short record must not panic
    raw.extend_from_slice(&[0xFF, 0xFE, b' ', b'X', 0x00]); // invalid UTF-8 must not panic

    parse_porcelain_z(repo, &raw, &mut map);
    assert_eq!(
        map.get(&normalize_path_key(&repo.join("POUs/Trạm_Điều_Khiển.TcPOU"))),
        Some(&GitChangeKind::Modified)
    );
    assert_eq!(
        map.get(&normalize_path_key(&repo.join("POUs/Mới.TcPOU"))),
        Some(&GitChangeKind::Untracked)
    );
    assert_eq!(
        map.get(&normalize_path_key(&repo.join("POUs/NewName.TcPOU"))),
        Some(&GitChangeKind::Renamed)
    );
    assert!(!map.contains_key(&normalize_path_key(&repo.join("POUs/OldName.TcPOU"))));
    assert!(!map.contains_key(&normalize_path_key(&repo.join("POUs/SrcCopy.TcPOU"))));

    // End-to-end with real git repo and Vietnamese filename
    let tmp = TempDirGuard::new("TcVisP105_GitVn");
    let run_git = |args: &[&str]| -> bool {
        Command::new("git")
            .args(args)
            .current_dir(&tmp.dir)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    if !run_git(&["init"])
        || !run_git(&["config", "user.email", "test@example.com"])
        || !run_git(&["config", "user.name", "Test"])
    {
        return;
    }

    let vn_mod = tmp.dir.join("POUs").join("Trạm_Điều_Khiển.TcPOU");
    write_file(
        &vn_mod,
        r#"<TcPlcObject><POU Name="TramDieuKhien"><Declaration><![CDATA[PROGRAM TramDieuKhien]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );
    if !run_git(&["add", "."]) || !run_git(&["commit", "-m", "init"]) {
        return;
    }

    let mut content = fs::read_to_string(&vn_mod).unwrap();
    content.push_str("\n<!-- modified -->\n");
    fs::write(&vn_mod, content).unwrap();

    let vn_new = tmp.dir.join("POUs").join("Cảm_Biến_Mới.TcPOU");
    write_file(
        &vn_new,
        r#"<TcPlcObject><POU Name="CamBienMoi"><Declaration><![CDATA[PROGRAM CamBienMoi]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    assert_eq!(
        ws.get_by_name("TramDieuKhien").unwrap().git_status,
        GitChangeKind::Modified
    );
    assert_eq!(
        ws.get_by_name("CamBienMoi").unwrap().git_status,
        GitChangeKind::Untracked
    );
}

#[test]
fn p1_05_plcproj_reload_returns_member_and_removed_uris() {
    let tmp = TempDirGuard::new("TcVisP105_PlcProj");
    let plcproj = tmp.dir.join("App.plcproj");
    write_file(
        &plcproj,
        r#"<Project><ItemGroup>
  <Compile Include="POUs\FB_Keep.TcPOU" />
  <Compile Include="POUs\FB_Drop.TcPOU" />
</ItemGroup></Project>"#,
    );
    write_file(
        &tmp.dir.join("POUs").join("FB_Keep.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_Keep"><Declaration><![CDATA[FUNCTION_BLOCK FB_Keep]]></Declaration>
        <Method Name="Run"><Declaration><![CDATA[METHOD Run : BOOL]]></Declaration></Method></POU></TcPlcObject>"#,
    );
    let drop_path = tmp.dir.join("POUs").join("FB_Drop.TcPOU");
    write_file(
        &drop_path,
        r#"<TcPlcObject><POU Name="FB_Drop"><Declaration><![CDATA[FUNCTION_BLOCK FB_Drop]]></Declaration>
        <Method Name="OldMethod"><Declaration><![CDATA[METHOD OldMethod : BOOL]]></Declaration></Method></POU></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&plcproj);
    let keep_method_uri = ws.get_by_name("FB_Keep.Run").unwrap().uri.clone();
    let drop_root_uri = ws.get_by_name("FB_Drop").unwrap().uri.clone();
    let drop_method_uri = ws.get_by_name("FB_Drop.OldMethod").unwrap().uri.clone();

    fs::remove_file(&drop_path).unwrap();
    write_file(
        &plcproj,
        r#"<Project><ItemGroup><Compile Include="POUs\FB_Keep.TcPOU" /></ItemGroup></Project>"#,
    );

    let payload = sync_paths(&mut ws, std::slice::from_ref(&plcproj)).expect("plcproj sync payload");
    assert!(
        payload.changed_uris.iter().any(|u| u.eq_ignore_ascii_case(&keep_method_uri)),
        "expected member URI FB_Keep.Run in changed_uris: {:?}",
        payload.changed_uris
    );
    assert!(
        payload.removed_uris.iter().any(|u| u.eq_ignore_ascii_case(&drop_root_uri)),
        "expected removed root URI FB_Drop: {:?}",
        payload.removed_uris
    );
    assert!(
        payload.removed_uris.iter().any(|u| u.eq_ignore_ascii_case(&drop_method_uri)),
        "expected removed member URI FB_Drop.OldMethod: {:?}",
        payload.removed_uris
    );
}

// --- P1-09: UNC/URI round-trip, .sln -> .tsproj -> .xti -> .plcproj, backup priority, nested plcproj, junction loop ---
#[test]
fn p1_09_unc_and_case_insensitive_file_uri_round_trip() {
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\unc\server\share\plc\MAIN.TcPOU")),
        PathBuf::from(r"\\server\share\plc\MAIN.TcPOU")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\plc\MAIN.TcPOU")),
        PathBuf::from(r"\\server\share\plc\MAIN.TcPOU")
    );

    #[cfg(windows)]
    {
        let unc = Path::new(r"\\server\share\a b\x.TcPOU");
        let uri = path_to_file_uri(unc);
        assert_eq!(uri, "file://server/share/a%20b/x.TcPOU");
        assert_eq!(file_uri_to_path(&uri), Some(unc.to_path_buf()));

        assert_eq!(
            file_uri_to_path("file:////server/share/x.TcPOU"),
            Some(PathBuf::from(r"\\server\share\x.TcPOU"))
        );
        assert_eq!(
            file_uri_to_path("FILE:///C:/x.TcPOU"),
            Some(PathBuf::from(r"C:\x.TcPOU"))
        );
        assert_eq!(
            file_uri_to_path("FiLe:///C:/Dev/C%23_TwinCAT/MAIN.TcPOU#M_Run"),
            Some(PathBuf::from(r"C:\Dev\C#_TwinCAT\MAIN.TcPOU"))
        );
    }
}

#[test]
fn p1_09_sln_tsproj_xti_to_plcproj_and_backup_does_not_overwrite_explicit() {
    let tmp = TempDirGuard::new("TcVisP109_Xti");
    let sln = tmp.dir.join("MySolution.sln");
    write_file(
        &sln,
        r#"Microsoft Visual Studio Solution File, Format Version 12.00
Project("{B1E792BE-AA5F-4E3C-8C82-674BF9C0715B}") = "TwinProj", "TwinProj\TwinProj.tsproj", "{00000000-0000-0000-0000-000000000001}"
EndProject
"#,
    );
    write_file(
        &tmp.dir.join("TwinProj").join("TwinProj.tsproj"),
        r#"<?xml version="1.0"?>
<TcSmProject>
  <Project>
    <Plc>
      <Project File="MainPlc.xti" />
    </Plc>
  </Project>
</TcSmProject>"#,
    );
    write_file(
        &tmp.dir.join("TwinProj").join("_Config").join("PLC").join("MainPlc.xti"),
        r#"<?xml version="1.0"?>
<TcSmItem>
  <Project GUID="{11111111-1111-1111-1111-111111111111}" Name="MainPlc" PrjFilePath="..\..\..\MainPlc\MainPlc.plcproj" />
</TcSmItem>"#,
    );
    write_file(
        &tmp.dir.join("MainPlc").join("MainPlc.plcproj"),
        r#"<Project><ItemGroup>
  <Compile Include="POUs\FB_Axis.TcPOU" />
</ItemGroup></Project>"#,
    );
    let explicit_fb = tmp.dir.join("MainPlc").join("POUs").join("FB_Axis.TcPOU");
    write_file(
        &explicit_fb,
        r#"<TcPlcObject><POU Name="FB_Axis"><Declaration><![CDATA[FUNCTION_BLOCK FB_Axis
VAR
    bExplicitMarker : BOOL;
END_VAR]]></Declaration></POU></TcPlcObject>"#,
    );
    // Backup copy in ZZ_Backup MUST NOT overwrite explicit POUs\FB_Axis.TcPOU
    write_file(
        &tmp.dir.join("MainPlc").join("ZZ_Backup").join("FB_Axis.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_Axis"><Declaration><![CDATA[FUNCTION_BLOCK FB_Axis
VAR
    bBackupMarker : BOOL;
END_VAR]]></Declaration></POU></TcPlcObject>"#,
    );
    // Ignored dir `_Boot` and nested `.plcproj` must NOT be scanned into MainPlc
    write_file(
        &tmp.dir.join("MainPlc").join("_Boot").join("FB_BootTrash.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_BootTrash"><Declaration><![CDATA[FUNCTION_BLOCK FB_BootTrash]]></Declaration></POU></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("MainPlc").join("SubProj").join("Sub.plcproj"),
        r#"<Project><ItemGroup><Compile Include="FB_SubOnly.TcPOU" /></ItemGroup></Project>"#,
    );
    write_file(
        &tmp.dir.join("MainPlc").join("SubProj").join("FB_SubOnly.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_SubOnly"><Declaration><![CDATA[FUNCTION_BLOCK FB_SubOnly]]></Declaration></POU></TcPlcObject>"#,
    );
    // Unrelated project outside .sln should NOT be loaded when loading .sln
    write_file(
        &tmp.dir.join("OtherProj").join("Other.plcproj"),
        r#"<Project><ItemGroup><Compile Include="FB_Other.TcPOU" /></ItemGroup></Project>"#,
    );
    write_file(
        &tmp.dir.join("OtherProj").join("FB_Other.TcPOU"),
        r#"<TcPlcObject><POU Name="FB_Other"><Declaration><![CDATA[FUNCTION_BLOCK FB_Other]]></Declaration></POU></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&sln);

    let fb = ws.get_by_name("FB_Axis").expect("FB_Axis from .sln -> .tsproj -> .xti -> .plcproj");
    assert!(
        fb.variables.iter().any(|v| v.name == "bExplicitMarker"),
        "backup copy overwrote explicit <Compile Include> FB_Axis!"
    );
    assert!(ws.get_by_name("FB_BootTrash").is_none(), "_Boot directory must be skipped");
    assert!(ws.get_by_name("FB_SubOnly").is_none(), "nested .plcproj directory must not be scanned");
    assert!(ws.get_by_name("FB_Other").is_none(), "unreferenced Other.plcproj must not be loaded from .sln");
}

#[cfg(windows)]
#[test]
fn p1_09_junction_loop_does_not_overflow_stack() {
    let tmp = TempDirGuard::new("TcVisP109_Junc");
    let sub = tmp.dir.join("POUs");
    fs::create_dir_all(&sub).unwrap();
    write_file(
        &sub.join("MAIN.TcPOU"),
        r#"<TcPlcObject><POU Name="MAIN"><Declaration><![CDATA[PROGRAM MAIN]]></Declaration></POU></TcPlcObject>"#,
    );

    let loop_link = sub.join("LoopBack");
    let ok = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&loop_link)
        .arg(&tmp.dir)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ok {
        return; // Skip if junction creation unavailable in environment
    }

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let _ = fs::remove_dir(&loop_link); // remove junction before TempDirGuard Drop
    assert!(ws.get_by_name("MAIN").is_some());
}

#[test]
fn p2_02_symbol_to_physical_line_rpc_maps_virtual_positions_for_vscode_host() {
    let tmp = TempDirGuard::new("TcVisP202_PhysLine");
    let pou = tmp.dir.join("POUs").join("FB_Demo.TcPOU");
    write_file(
        &pou,
        concat!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n",
            "<TcPlcObject Version=\"1.1.0.1\">\n",
            "  <POU Name=\"FB_Demo\">\n",
            "    <Declaration><![CDATA[FUNCTION_BLOCK FB_Demo\n",
            "VAR\n",
            "    nVal : INT;\n",
            "END_VAR]]></Declaration>\n",
            "    <Implementation>\n",
            "      <ST><![CDATA[nVal := 42;]]></ST>\n",
            "    </Implementation>\n",
            "  </POU>\n",
            "</TcPlcObject>\n",
        ),
    );

    let rpc = RpcDispatcher::new(None);
    let load_res = rpc
        .dispatch_method("workspace/load", json!({ "path": tmp.dir.to_string_lossy() }))
        .expect("workspace/load");
    let uri = load_res["objects"][0]["uri"].as_str().expect("uri");

    let decl_pos = rpc
        .dispatch_method(
            "symbol/toPhysicalLine",
            json!({ "uri": uri, "line": 2, "character": 4 }),
        )
        .expect("toPhysicalLine decl");
    assert_eq!(decl_pos["physicalLine"].as_u64(), Some(6)); // 1-based physical line of `nVal : INT;`
    assert_eq!(decl_pos["physicalColumn"].as_u64(), Some(5));

    let impl_pos = rpc
        .dispatch_method(
            "symbol/toPhysicalLine",
            json!({ "uri": uri, "line": 4, "character": 0 }),
        )
        .expect("toPhysicalLine impl");
    assert_eq!(impl_pos["physicalLine"].as_u64(), Some(9)); // 1-based physical line of `<ST><![CDATA[nVal := 42;]]>`
    assert!(impl_pos["physicalColumn"].as_u64().unwrap() > 1);

    let missing = rpc
        .dispatch_method(
            "symbol/toPhysicalLine",
            json!({ "uri": "file:///missing.TcPOU", "line": 0, "character": 0 }),
        )
        .expect("toPhysicalLine missing");
    assert!(missing.is_null());
}

#[test]
fn gate6_get_outline_preserves_hash_in_project_directory_path() {
    let tmp = TempDirGuard::new("TcVisHashDir");
    let proj_dir = tmp.dir.join("C#_Plc");
    let pou = proj_dir.join("POUs").join("MAIN.TcPOU");
    write_file(
        &pou,
        concat!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n",
            "<TcPlcObject Version=\"1.1.0.1\">\n",
            "  <POU Name=\"MAIN\">\n",
            "    <Declaration><![CDATA[PROGRAM MAIN\nVAR\nEND_VAR]]></Declaration>\n",
            "    <Implementation><ST><![CDATA[]]></ST></Implementation>\n",
            "    <Method Name=\"M_Run\">\n",
            "      <Declaration><![CDATA[METHOD M_Run : BOOL]]></Declaration>\n",
            "      <Implementation><ST><![CDATA[M_Run := TRUE;]]></ST></Implementation>\n",
            "    </Method>\n",
            "  </POU>\n",
            "</TcPlcObject>\n",
        ),
    );

    let rpc = RpcDispatcher::new(None);
    rpc.dispatch_method(
        "workspace/load",
        json!({ "path": proj_dir.to_string_lossy() }),
    )
    .expect("workspace/load");

    let outline = rpc
        .dispatch_method(
            "symbol/getOutline",
            json!({ "uriOrName": pou.to_string_lossy() }),
        )
        .expect("symbol/getOutline root");
    assert_eq!(outline["displayText"].as_str(), Some("MAIN"));

    let method_outline = rpc
        .dispatch_method(
            "symbol/getOutline",
            json!({
                "uriOrName": pou.to_string_lossy(),
                "memberHint": "M_Run",
                "memberHints": ["MAIN.M_Run", "M_Run"]
            }),
        )
        .expect("symbol/getOutline member");
    assert_eq!(method_outline["displayText"].as_str(), Some("MAIN.M_Run"));
}

#[test]
fn gate6_overview_skips_multiline_block_comments_and_inline_comments() {
    let tmp = TempDirGuard::new("TcVisOverviewComments");
    write_file(
        &tmp.dir.join("I_Cylinder.TcIO"),
        r#"<TcPlcObject><Itf Name="I_Cylinder"><Declaration><![CDATA[INTERFACE I_Cylinder]]></Declaration></Itf></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("FB_Cylinder.TcPOU"),
        concat!(
            "<TcPlcObject><POU Name=\"FB_Cylinder\"><Declaration><![CDATA[",
            "(* FB_Cylinder        - number of control signals:\n",
            "                        one direction is controllable\n",
            "                      - type of feedback signal:\n",
            "                        feedback in base and work position   *)\n",
            "\n",
            "FUNCTION_BLOCK FB_Cylinder IMPLEMENTS I_Cylinder (* trailing *)\n",
            "VAR\n",
            "    bBusy : BOOL;\n",
            "END_VAR",
            "]]></Declaration></POU></TcPlcObject>",
        ),
    );
    write_file(
        &tmp.dir.join("MAIN.TcPOU"),
        concat!(
            "<TcPlcObject><POU Name=\"MAIN\"><Declaration><![CDATA[",
            "(*\n",
            "  OOP: Extended sample\n",
            "*)\n",
            "{attribute 'qualified_only'}\n",
            "PROGRAM MAIN // entry point\n",
            "VAR\n",
            "END_VAR",
            "]]></Declaration></POU></TcPlcObject>",
        ),
    );
    write_file(
        &tmp.dir.join("E_PMLState.TcDUT"),
        r#"<TcPlcObject><DUT Name="E_PMLState"><Declaration><![CDATA[TYPE E_PMLState :
(
    UNDEFINED := 0,
    IDLE := 1
);
END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("ST_Data.TcDUT"),
        r#"<TcPlcObject><DUT Name="ST_Data"><Declaration><![CDATA[TYPE ST_Data :
STRUCT
    nVal : INT;
END_STRUCT
END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("U_Payload.TcDUT"),
        r#"<TcPlcObject><DUT Name="U_Payload"><Declaration><![CDATA[TYPE U_Payload :
UNION
    nRaw : UDINT;
END_UNION
END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("T_Speed.TcDUT"),
        r#"<TcPlcObject><DUT Name="T_Speed"><Declaration><![CDATA[TYPE T_Speed : LREAL; END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let overview = ws.build_project_overview().expect("overview");
    let labels: Vec<&str> = overview
        .parts
        .iter()
        .map(|p| p.display_text.as_str())
        .collect();

    assert!(
        labels.contains(&"[FB] FUNCTION_BLOCK FB_Cylinder IMPLEMENTS I_Cylinder"),
        "unexpected overview labels: {:?}",
        labels
    );
    assert!(
        labels.contains(&"[PRG] PROGRAM MAIN"),
        "unexpected overview labels: {:?}",
        labels
    );
    assert!(
        labels.contains(&"[ENUM] TYPE E_PMLState"),
        "unexpected overview labels: {:?}",
        labels
    );
    assert!(
        labels.contains(&"[DUT] TYPE ST_Data"),
        "unexpected overview labels: {:?}",
        labels
    );
    assert!(
        labels.contains(&"[UNION] TYPE U_Payload"),
        "unexpected overview labels: {:?}",
        labels
    );
    assert!(
        labels.contains(&"[TYPE] TYPE T_Speed : LREAL; END_TYPE"),
        "unexpected overview labels: {:?}",
        labels
    );
    assert!(
        labels
            .iter()
            .all(|l| !l.contains("controllable") && !l.contains("OOP: Extended sample")),
        "overview leaked comment text: {:?}",
        labels
    );
}

#[test]
fn gate6_links_and_auto_expand_return_deduped_sorted_occurrences_with_roles() {
    let tmp = TempDirGuard::new("TcVisOccurrences");
    write_file(
        &tmp.dir.join("E_PMLUnitMode.TcDUT"),
        r#"<TcPlcObject><DUT Name="E_PMLUnitMode"><Declaration><![CDATA[TYPE E_PMLUnitMode : (UNDEFINED := 0, AUTOMATIC := 1); END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("FB_Machine.TcPOU"),
        concat!(
            "<TcPlcObject><POU Name=\"FB_Machine\"><Declaration><![CDATA[",
            "FUNCTION_BLOCK FB_Machine\n",
            "VAR\n",
            "    ePMLUnitMode : E_PMLUnitMode;\n",
            "    ePMLUnitModeRequested : E_PMLUnitMode;\n",
            "END_VAR",
            "]]></Declaration><Implementation><ST><![CDATA[",
            "ePMLUnitMode := ePMLUnitModeRequested;\n",
            "]]></ST></Implementation></POU></TcPlcObject>",
        ),
    );

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let fb_uri = ws.get_by_name("FB_Machine").unwrap().uri.clone();
    let enum_uri = ws.get_by_name("E_PMLUnitMode").unwrap().uri.clone();

    let links = ws.compute_links_between_open_windows(
        &[fb_uri.clone(), enum_uri.clone()],
        Some(&fb_uri),
        "outgoing",
    );
    assert_eq!(links.len(), 1);
    let occs = &links[0].occurrences;
    assert_eq!(occs.len(), 4, "expected both declarations and implementation accesses, got {:?}", occs);
    assert_eq!(occs[0].label, "ePMLUnitMode");
    assert_eq!(occs[0].anchor_line, 2);
    assert_eq!(occs[0].role, "decl");
    assert_eq!(occs[1].label, "ePMLUnitModeRequested");
    assert_eq!(occs[1].anchor_line, 3);
    assert_eq!(occs[1].role, "decl");
    assert_eq!(occs[2].label, "ePMLUnitMode");
    assert_eq!(occs[2].anchor_line, 5);
    assert_eq!(occs[2].role, "access");
    assert_eq!(occs[3].label, "ePMLUnitModeRequested");
    assert_eq!(occs[3].anchor_line, 5);
    assert_eq!(occs[3].role, "access");

    let graph = ws.build_auto_expand_graph("FB_Machine", 1).expect("autoExpand");
    let edge = graph
        .edges
        .iter()
        .find(|e| e.target_uri.eq_ignore_ascii_case(&enum_uri))
        .expect("edge FB_Machine -> E_PMLUnitMode");
    assert_eq!(edge.occurrences, *occs);
}

#[test]
fn live_sync_workspace_reload_and_get_summary_track_new_and_deleted_pous() {
    let tmp = TempDirGuard::new("ReloadSummary");
    let pou_dir = tmp.dir.join("POUs");
    fs::create_dir_all(&pou_dir).unwrap();
    let plcproj = tmp.dir.join("LivePlc.plcproj");
    write_file(
        &plcproj,
        r#"<Project><ItemGroup><Compile Include="POUs\MAIN.TcPOU" /></ItemGroup></Project>"#,
    );
    write_file(
        &pou_dir.join("MAIN.TcPOU"),
        r#"<TcPlcObject><POU Name="MAIN"><Declaration><![CDATA[PROGRAM MAIN]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );

    let rpc = RpcDispatcher::new(None);
    let load_res = rpc
        .dispatch_method("workspace/load", json!({ "path": plcproj.to_string_lossy() }))
        .expect("workspace/load");
    assert_eq!(load_res["rootCount"], 1);

    // Add a new POU on disk without calling workspace/load again
    let added = pou_dir.join("FB_Added.TcPOU");
    write_file(
        &added,
        r#"<TcPlcObject><POU Name="FB_Added"><Declaration><![CDATA[FUNCTION_BLOCK FB_Added]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#,
    );

    let reload_add = rpc
        .dispatch_method("workspace/reload", json!({}))
        .expect("workspace/reload add");
    assert_eq!(reload_add["summary"]["rootCount"], 2);
    assert!(reload_add["objectsUpdated"]["changedUris"]
        .as_array()
        .unwrap()
        .iter()
        .any(|u| u.as_str().unwrap_or("").ends_with("FB_Added.TcPOU")));

    let summary_after_add = rpc
        .dispatch_method("workspace/getSummary", json!({}))
        .expect("workspace/getSummary");
    assert_eq!(summary_after_add["rootCount"], 2);
    assert!(summary_after_add["objects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["qualifiedName"] == "FB_Added"));

    // Delete the added POU and verify removedUris
    fs::remove_file(&added).unwrap();
    let reload_del = rpc
        .dispatch_method("workspace/reload", json!({}))
        .expect("workspace/reload delete");
    assert_eq!(reload_del["summary"]["rootCount"], 1);
    assert!(reload_del["objectsUpdated"]["removedUris"]
        .as_array()
        .unwrap()
        .iter()
        .any(|u| u.as_str().unwrap_or("").ends_with("FB_Added.TcPOU")));
}

#[test]
fn gvl_occurrences_and_usage_lines_cover_reads_writes_structs_unqualified_and_decl() {
    let tmp = TempDirGuard::new("TcVisGvlOccurrences");
    write_file(
        &tmp.dir.join("ST_AxisCtrl.TcDUT"),
        r#"<TcPlcObject><DUT Name="ST_AxisCtrl"><Declaration><![CDATA[TYPE ST_AxisCtrl :
STRUCT
    fPos : LREAL;
END_STRUCT
END_TYPE]]></Declaration></DUT></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("GVL_Axis.TcGVL"),
        r#"<TcPlcObject><GVL Name="GVL_Axis"><Declaration><![CDATA[VAR_GLOBAL CONSTANT
    cMax : INT := 4;
END_VAR
VAR_GLOBAL
    bEnable : BOOL;
    gstCtrl : ST_AxisCtrl;
    g_nCount : INT;
END_VAR]]></Declaration></GVL></TcPlcObject>"#,
    );
    write_file(
        &tmp.dir.join("PRG_Axis.TcPOU"),
        concat!(
            "<TcPlcObject><POU Name=\"PRG_Axis\"><Declaration><![CDATA[",
            "(* Header comment *)\n",
            "PROGRAM PRG_Axis\n",
            "VAR\n",
            "    // Comment before decl\n",
            "    aPos : ARRAY[1..GVL_Axis.cMax] OF LREAL;\n",
            "    bLocal : BOOL;\n",
            "END_VAR",
            "]]></Declaration><Implementation><ST><![CDATA[",
            "// Implementation comment\n",
            "bLocal := GVL_Axis.bEnable;\n",
            "GVL_Axis.bEnable := FALSE;\n",
            "GVL_Axis.gstCtrl.fPos := 12.5;\n",
            "aPos[1] := GVL_Axis.gstCtrl.fPos;\n",
            "GVL_Axis.bEnable := TRUE;\n",
            "g_nCount := g_nCount + 1;\n",
            "]]></ST></Implementation></POU></TcPlcObject>",
        ),
    );

    let mut ws = Workspace::new();
    ws.load_path(&tmp.dir);
    let prg = ws.get_by_name("PRG_Axis").expect("PRG_Axis");
    let gvl = ws.get_by_name("GVL_Axis").expect("GVL_Axis");
    let prg_uri = prg.uri.clone();
    let gvl_uri = gvl.uri.clone();

    // Virtual lines in PRG_Axis:
    // 0: (* Header comment *)
    // 1: PROGRAM PRG_Axis
    // 2: VAR
    // 3:     // Comment before decl
    // 4:     aPos : ARRAY[1..GVL_Axis.cMax] OF LREAL;
    // 5:     bLocal : BOOL;
    // 6: END_VAR
    // 7: // Implementation comment
    // 8: bLocal := GVL_Axis.bEnable;
    // 9: GVL_Axis.bEnable := FALSE;
    // 10: GVL_Axis.gstCtrl.fPos := 12.5;
    // 11: aPos[1] := GVL_Axis.gstCtrl.fPos;
    // 12: GVL_Axis.bEnable := TRUE;
    // 13: g_nCount := g_nCount + 1;
    let accesses = ws.detect_gvl_accesses(prg);
    let c_max = accesses
        .iter()
        .find(|a| a.symbol_name == "cMax" && !a.is_write)
        .expect("GVL_Axis.cMax read in decl");
    assert_eq!(c_max.usage_lines, vec![4]);

    let b_en_r = accesses
        .iter()
        .find(|a| a.symbol_name == "bEnable" && !a.is_write)
        .expect("GVL_Axis.bEnable read");
    assert_eq!(b_en_r.usage_lines, vec![8]);

    let b_en_w = accesses
        .iter()
        .find(|a| a.symbol_name == "bEnable" && a.is_write)
        .expect("GVL_Axis.bEnable write");
    assert_eq!(b_en_w.usage_lines, vec![9, 12]);

    let gst_w = accesses
        .iter()
        .find(|a| a.symbol_name == "gstCtrl" && a.is_write)
        .expect("GVL_Axis.gstCtrl write");
    assert_eq!(gst_w.usage_lines, vec![10]);

    let gst_r = accesses
        .iter()
        .find(|a| a.symbol_name == "gstCtrl" && !a.is_write)
        .expect("GVL_Axis.gstCtrl read");
    assert_eq!(gst_r.usage_lines, vec![11]);

    let unqual_w = accesses
        .iter()
        .find(|a| a.symbol_name == "g_nCount" && a.is_write)
        .expect("unqualified g_nCount write");
    assert_eq!(unqual_w.usage_lines, vec![13]);

    let unqual_r = accesses
        .iter()
        .find(|a| a.symbol_name == "g_nCount" && !a.is_write)
        .expect("unqualified g_nCount read");
    assert_eq!(unqual_r.usage_lines, vec![13]);

    // Check outline attributes carry usage_lines and exact target definition_range
    let outline = ws.build_symbol_outline(prg);
    let b_en_write_attr = outline
        .attributes
        .iter()
        .find(|a| a.kind == "GVL Write: GVL_Axis.bEnable")
        .expect("GVL Write: GVL_Axis.bEnable attr");
    assert_eq!(b_en_write_attr.usage_lines, vec![9, 12]);
    let def_range = b_en_write_attr
        .definition_range
        .expect("definition_range for bEnable");
    assert_eq!(def_range[0].line, 4, "bEnable declared on line 4 of GVL_Axis");

    let c_max_attr = outline
        .attributes
        .iter()
        .find(|a| a.kind == "GVL Read: GVL_Axis.cMax")
        .expect("GVL Read: GVL_Axis.cMax attr");
    assert_eq!(c_max_attr.usage_lines, vec![4]);
    assert_eq!(c_max_attr.definition_range.unwrap()[0].line, 1);

    // Check occurrences on PRG_Axis -> GVL_Axis edge
    let links = ws.compute_links_between_open_windows(
        &[prg_uri.clone(), gvl_uri.clone()],
        Some(&prg_uri),
        "outgoing",
    );
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].edge_kind, "gvlWrite");
    let occs = &links[0].occurrences;
    assert!(
        occs.iter().all(|o| o.role == "access"),
        "all GVL occurrences must have role='access': {:?}",
        occs
    );
    let pairs: Vec<(usize, &str)> = occs
        .iter()
        .map(|o| (o.anchor_line, o.label.as_str()))
        .collect();
    assert_eq!(
        pairs,
        vec![
            (4, "GVL_Axis.cMax"),
            (8, "GVL_Axis.bEnable"),
            (9, "GVL_Axis.bEnable"),
            (10, "GVL_Axis.gstCtrl.fPos"),
            (11, "GVL_Axis.gstCtrl"),
            (12, "GVL_Axis.bEnable"),
            (13, "GVL_Axis.g_nCount"),
        ],
        "unexpected GVL occurrences: {:?}",
        occs
    );

    let graph = ws.build_auto_expand_graph("PRG_Axis", 1).expect("autoExpand");
    let edge = graph
        .edges
        .iter()
        .find(|e| e.target_uri.eq_ignore_ascii_case(&gvl_uri))
        .expect("edge PRG_Axis -> GVL_Axis");
    assert_eq!(edge.occurrences, *occs);
}
