use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use tc_visualizer_core::adapters::PlcObjectKind;
use tc_visualizer_core::rpc::RpcDispatcher;
use tc_visualizer_core::semantic::inspector::inspect_variable;
use tc_visualizer_core::semantic::models::OutlinePartDto;
use tc_visualizer_core::semantic::workspace::{
    ResolveDefinitionOutcome, ResolveParentOutcome, Workspace,
};
use tc_visualizer_core::watcher::{sync_paths, NotificationCallback};

static TEST_COUNTER: AtomicUsize = AtomicUsize::new(1);

struct TempProject {
    dir: PathBuf,
}

impl TempProject {
    fn new_empty() -> Self {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "TcVisRustTest_{}_{}",
            std::process::id(),
            id
        ));
        fs::create_dir_all(&dir).unwrap();
        Self { dir }
    }

    fn new() -> Self {
        let proj = Self::new_empty();
        seed_sample_project(&proj.dir);
        proj
    }

    fn plcproj(&self) -> PathBuf {
        self.dir.join("SamplePlc.plcproj")
    }
}

impl Drop for TempProject {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn find_line_col(text: &str, line_substr: &str, token: &str) -> (usize, usize) {
    for (idx, line) in text.split('\n').enumerate() {
        if line.contains(line_substr) {
            let byte_pos = line
                .find(token)
                .unwrap_or_else(|| panic!("token '{}' not found on line '{}'", token, line));
            let utf16_col = line[..byte_pos].encode_utf16().count() + 1;
            return (idx, utf16_col);
        }
    }
    panic!("line containing '{}' not found", line_substr);
}

fn seed_sample_project(dir: &Path) {
    fs::write(
        dir.join("SamplePlc.plcproj"),
        r#"<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <ItemGroup>
    <Compile Include="POUs\MAIN.TcPOU" />
    <Compile Include="POUs\FB_BaseAxis.TcPOU" />
    <Compile Include="POUs\FB_Axis.TcPOU" />
    <Compile Include="POUs\I_Axis.TcIO" />
    <Compile Include="DUTs\ST_AxisConfig.TcDUT" />
    <Compile Include="DUTs\E_AxisState.TcDUT" />
    <Compile Include="GVLs\GVL_IO.TcGVL" />
  </ItemGroup>
</Project>
"#,
    )
    .unwrap();

    fs::create_dir_all(dir.join("POUs")).unwrap();
    fs::create_dir_all(dir.join("DUTs")).unwrap();
    fs::create_dir_all(dir.join("GVLs")).unwrap();

    fs::write(
        dir.join("POUs").join("I_Axis.TcIO"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <Itf Name="I_Axis" Id="{11111111-1111-1111-1111-111111111111}">
    <Declaration><![CDATA[INTERFACE I_Axis]]></Declaration>
    <Method Name="MoveAbs" Id="{11111111-1111-1111-1111-111111111112}">
      <Declaration><![CDATA[METHOD MoveAbs : BOOL
VAR_INPUT
    fPos : LREAL;
END_VAR]]></Declaration>
    </Method>
  </Itf>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("DUTs").join("ST_AxisConfig.TcDUT"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <DUT Name="ST_AxisConfig" Id="{22222222-2222-2222-2222-222222222222}">
    <Declaration><![CDATA[TYPE ST_AxisConfig :
STRUCT
    fTargetPos : LREAL := 100.0; // Target setpoint in mm
    fVelocity  : LREAL := 50.0;
END_STRUCT
END_TYPE]]></Declaration>
  </DUT>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("DUTs").join("E_AxisState.TcDUT"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <DUT Name="E_AxisState" Id="{22222222-2222-2222-2222-222222222223}">
    <Declaration><![CDATA[{attribute 'qualified_only'}
TYPE E_AxisState :
(
    Idle := 0,
    Moving := 1,
    Error := 99
);
END_TYPE]]></Declaration>
  </DUT>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("GVLs").join("GVL_IO.TcGVL"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <GVL Name="GVL_IO" Id="{33333333-3333-3333-3333-333333333333}">
    <Declaration><![CDATA[{attribute 'qualified_only'}
VAR_GLOBAL
    bEmergencyStop AT %I* : BOOL; // Hardwired E-Stop input
    bRunLight      AT %Q* : BOOL := FALSE;
END_VAR]]></Declaration>
  </GVL>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("POUs").join("FB_BaseAxis.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_BaseAxis" Id="{44444444-4444-4444-4444-444444444444}" SpecialFunc="None">
    <Declaration><![CDATA[FUNCTION_BLOCK FB_BaseAxis
VAR
    /// Base enable latch
    _bEnabled : BOOL := FALSE;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[]]></ST></Implementation>
    <Method Name="Enable" Id="{44444444-4444-4444-4444-444444444445}">
      <Declaration><![CDATA[METHOD PUBLIC Enable : BOOL
VAR_INPUT
    bEnable : BOOL;
END_VAR]]></Declaration>
      <Implementation><ST><![CDATA[_bEnabled := bEnable;
Enable := _bEnabled;]]></ST></Implementation>
    </Method>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("POUs").join("FB_Axis.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_Axis" Id="{55555555-5555-5555-5555-555555555555}" SpecialFunc="None">
    <Declaration><![CDATA[{attribute 'call_after_init'}
FUNCTION_BLOCK FB_Axis EXTENDS FB_BaseAxis IMPLEMENTS I_Axis
VAR_INPUT
    stConfig : ST_AxisConfig; // Axis configuration
END_VAR
VAR
    _fActualPos : LREAL := 0.0; (* Current position *)
    eState : E_AxisState := E_AxisState.Idle;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[(* Cyclic axis update *)
_fActualPos := stConfig.fTargetPos;
IF _bEnabled THEN
    eState := E_AxisState.Moving;
END_IF]]></ST></Implementation>
    <Method Name="MoveAbs" Id="{55555555-5555-5555-5555-555555555556}">
      <Declaration><![CDATA[METHOD PUBLIC MoveAbs : BOOL
VAR_INPUT
    fPos : LREAL; // Target position input
END_VAR]]></Declaration>
      <Implementation><ST><![CDATA[// Move to absolute position
_fActualPos := fPos;
MoveAbs := TRUE;]]></ST></Implementation>
    </Method>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("POUs").join("MAIN.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="MAIN" Id="{66666666-6666-6666-6666-666666666666}" SpecialFunc="None">
    <Declaration><![CDATA[PROGRAM MAIN
VAR
    /// Primary servo axis controller
    fbAxis : FB_Axis;
    stCfg  : ST_AxisConfig;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[IF NOT GVL_IO.bEmergencyStop THEN
    GVL_IO.bRunLight := TRUE;
    fbAxis.Enable(bEnable := TRUE);
    fbAxis.MoveAbs(fPos := stCfg.fTargetPos);
END_IF]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();
}

#[test]
fn loads_plc_project_and_resolves_nested_calls_and_inheritance() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    assert_eq!(ws.get_all_root_objects().len(), 7);

    let main_obj = ws.get_by_name("MAIN").unwrap().clone();
    assert_eq!(main_obj.kind, PlcObjectKind::Program);

    let (call_line, fb_col) = find_line_col(&main_obj.virtual_text, "fbAxis.MoveAbs", "fbAxis");
    let (_, move_col) = find_line_col(&main_obj.virtual_text, "fbAxis.MoveAbs", "MoveAbs");

    let fb_res = ws.resolve_definition_at(&main_obj.uri, call_line, fb_col, -1, -1);
    let ResolveDefinitionOutcome::Found(fb_syms) = fb_res else {
        panic!("expected FB_Axis");
    };
    assert_eq!(fb_syms.len(), 1);
    assert!(fb_syms[0].display_text.contains("FB_Axis"));
    assert_eq!(fb_syms[0].kind, "Function Block");
    assert!(fb_syms[0]
        .attributes
        .iter()
        .any(|a| a.kind.contains("EXTENDS FB_BaseAxis")));
    assert!(fb_syms[0]
        .attributes
        .iter()
        .any(|a| a.kind.contains("IMPLEMENTS I_Axis")));

    let method_res = ws.resolve_definition_at(&main_obj.uri, call_line, move_col, -1, -1);
    let ResolveDefinitionOutcome::Found(method_syms) = method_res else {
        panic!("expected MoveAbs method");
    };
    assert_eq!(method_syms[0].kind, "Method");
    assert!(method_syms[0].display_text.contains("MoveAbs"));

    // Inherited Enable() from FB_BaseAxis via EXTENDS
    let (inh_line, enable_col) = find_line_col(&main_obj.virtual_text, "fbAxis.Enable", "Enable");
    let base_res = ws.resolve_definition_at(&main_obj.uri, inh_line, enable_col, -1, -1);
    let ResolveDefinitionOutcome::Found(base_syms) = base_res else {
        panic!("expected Enable");
    };
    assert!(base_syms[0].display_text.contains("Enable"));

    // GVL_IO
    let (gvl_line, gvl_col) = find_line_col(&main_obj.virtual_text, "GVL_IO.bEmergencyStop", "GVL_IO");
    let gvl_res = ws.resolve_definition_at(&main_obj.uri, gvl_line, gvl_col, -1, -1);
    let ResolveDefinitionOutcome::Found(gvl_syms) = gvl_res else {
        panic!("expected GVL_IO");
    };
    assert_eq!(gvl_syms[0].kind, "GVL");

    // Parent definer from FB_Axis.MoveAbs -> FB_Axis
    let ResolveParentOutcome::Symbol(parent) = ws.resolve_parent_definer(&method_syms[0].uri)
    else {
        panic!("expected FB_Axis parent");
    };
    assert!(parent.display_text.contains("FB_Axis"));
}

#[test]
fn extracts_comments_var_ranges_and_serializes_valid_outline_json() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let fb_axis = ws.get_by_name("FB_Axis").unwrap();
    assert_eq!(fb_axis.var_ranges.len(), 2); // VAR_INPUT and VAR

    let outline = ws.build_symbol_outline(fb_axis);
    let text_parts: Vec<_> = outline
        .parts
        .iter()
        .filter_map(|p| match p {
            OutlinePartDto::Text(t) => Some(t),
            _ => None,
        })
        .collect();
    assert_eq!(text_parts.len(), 2);

    let json = serde_json::to_string(&outline).unwrap();
    assert!(json.contains("\"CLASS_TYPE\":\"Symbol\""));
    assert!(json.contains("\"language\":\"iecst\""));
    assert!(json.contains("\"varRanges\""));
    assert!(!json.contains("\"commentRanges\""));
    assert!(!json.contains("\"sourceReference\""));
    assert!(!json.contains("\"documentHash\""));
}

#[test]
fn detects_gvl_read_and_write_accesses_as_badges() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let main_obj = ws.get_by_name("MAIN").unwrap();
    let accesses = ws.detect_gvl_accesses(main_obj);
    assert!(accesses
        .iter()
        .any(|a| a.gvl_name == "GVL_IO" && a.symbol_name == "bEmergencyStop" && !a.is_write));
    assert!(accesses
        .iter()
        .any(|a| a.gvl_name == "GVL_IO" && a.symbol_name == "bRunLight" && a.is_write));

    let outline = ws.build_symbol_outline(main_obj);
    assert!(outline
        .attributes
        .iter()
        .any(|a| a.kind == "GVL Read: GVL_IO.bEmergencyStop"));
    assert!(outline
        .attributes
        .iter()
        .any(|a| a.kind == "GVL Write: GVL_IO.bRunLight"));
}

#[test]
fn builds_auto_expand_graph_for_one_and_two_levels() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let depth1 = ws.build_auto_expand_graph("MAIN", 1).unwrap();
    assert!(depth1.nodes.iter().any(|n| n.display_text.contains("MAIN")));
    assert!(depth1.nodes.iter().any(|n| n.display_text.contains("FB_Axis")));
    assert!(depth1.nodes.iter().any(|n| n.display_text.contains("GVL_IO")));
    assert!(depth1.nodes.iter().any(|n| n.display_text.contains("MoveAbs")));

    let main_obj = ws.get_by_name("MAIN").unwrap();
    let fb_axis_uri = ws.get_by_name("FB_Axis").unwrap().uri.clone();
    let st_cfg_uri = ws.get_by_name("ST_AxisConfig").unwrap().uri.clone();
    let (fb_decl_line, _) = find_line_col(&main_obj.virtual_text, "fbAxis : FB_Axis;", "fbAxis");
    let (cfg_decl_line, _) =
        find_line_col(&main_obj.virtual_text, "stCfg  : ST_AxisConfig;", "stCfg");

    let fb_edge = depth1
        .edges
        .iter()
        .find(|e| e.source_uri == main_obj.uri && e.target_uri == fb_axis_uri)
        .expect("expected MAIN -> FB_Axis edge");
    assert_eq!(
        fb_edge.anchor_range.map(|r| r[0].line),
        Some(fb_decl_line)
    );

    let cfg_edge = depth1
        .edges
        .iter()
        .find(|e| e.source_uri == main_obj.uri && e.target_uri == st_cfg_uri)
        .expect("expected MAIN -> ST_AxisConfig edge");
    assert_eq!(
        cfg_edge.anchor_range.map(|r| r[0].line),
        Some(cfg_decl_line)
    );

    let depth2 = ws.build_auto_expand_graph("MAIN", 2).unwrap();
    assert!(depth2
        .nodes
        .iter()
        .any(|n| n.display_text.contains("FB_BaseAxis")));
    assert!(depth2.nodes.iter().any(|n| n.display_text.contains("I_Axis")));
    assert!(depth2.edges.len() >= depth1.edges.len());
    assert!(depth2
        .edges
        .iter()
        .any(|e| e.edge_kind == "extends" && e.anchor_range.is_some()));
    assert!(depth2
        .edges
        .iter()
        .any(|e| e.edge_kind == "implements" && e.anchor_range.is_some()));
    assert!(depth2
        .edges
        .iter()
        .any(|e| e.edge_kind == "gvlWrite" && e.anchor_range.is_some()));
}

#[test]
fn detects_git_modified_and_untracked_files() {
    let proj = TempProject::new();
    let run_git = |args: &[&str]| -> bool {
        Command::new("git")
            .args(args)
            .current_dir(&proj.dir)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };

    if !run_git(&["init"])
        || !run_git(&["config", "user.email", "test@example.com"])
        || !run_git(&["config", "user.name", "Test"])
        || !run_git(&["add", "."])
        || !run_git(&["commit", "-m", "init"])
    {
        return; // Skip if git unavailable
    }

    let main_path = proj.dir.join("POUs").join("MAIN.TcPOU");
    let mut content = fs::read_to_string(&main_path).unwrap();
    content.push_str("\n<!-- modified -->\n");
    fs::write(&main_path, content).unwrap();

    fs::write(
        proj.dir.join("POUs").join("FC_Helper.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FC_Helper" Id="{77777777-7777-7777-7777-777777777777}" SpecialFunc="None">
    <Declaration><![CDATA[FUNCTION FC_Helper : INT]]></Declaration>
    <Implementation><ST><![CDATA[FC_Helper := 1;]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    let mut ws = Workspace::new();
    ws.load_path(&proj.dir);

    let main_outline = ws.build_symbol_outline(ws.get_by_name("MAIN").unwrap());
    assert!(main_outline
        .attributes
        .iter()
        .any(|a| a.kind == "GIT: Modified"));

    let helper_outline = ws.build_symbol_outline(ws.get_by_name("FC_Helper").unwrap());
    assert!(helper_outline
        .attributes
        .iter()
        .any(|a| a.kind == "GIT: Untracked"));
}

#[test]
fn resolves_overview_items_and_member_rows_directly() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let overview = ws.build_project_overview().unwrap();
    assert!(!overview.parts.is_empty());

    for part in &overview.parts {
        let res = ws.resolve_definition_at(&part.uri, 0, 0, 0, 0);
        assert!(matches!(res, ResolveDefinitionOutcome::Found(ref v) if v.len() == 1));
    }

    let fallback = ws.resolve_definition_at(&overview.uri, 0, 0, 0, 0);
    assert!(matches!(fallback, ResolveDefinitionOutcome::Found(ref v) if v.len() == 1));

    let fb_outline = ws.build_symbol_outline(ws.get_by_name("FB_Axis").unwrap());
    let move_abs_row = fb_outline
        .parts
        .iter()
        .find_map(|p| match p {
            OutlinePartDto::Symbol(s) if s.display_text.contains("MoveAbs") => Some(s),
            _ => None,
        })
        .unwrap();
    let method_res = ws.resolve_definition_at(&move_abs_row.uri, 0, 0, 0, 0);
    assert!(
        matches!(method_res, ResolveDefinitionOutcome::Found(ref v) if v.len() == 1 && v[0].kind == "Method")
    );

    let fb_axis = ws.get_by_name("FB_Axis").unwrap().clone();
    let (hdr_line, hdr_col) =
        find_line_col(&fb_axis.virtual_text, "FUNCTION_BLOCK FB_Axis", "FB_Axis");
    let self_res = ws.resolve_definition_at(&fb_axis.uri, hdr_line, hdr_col, -1, -1);
    assert!(matches!(self_res, ResolveDefinitionOutcome::SelfReference));
}

#[test]
fn computes_links_only_between_open_windows_in_all_three_directions() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let main_uri = ws.get_by_name("MAIN").unwrap().uri.clone();
    let fb_uri = ws.get_by_name("FB_Axis").unwrap().uri.clone();
    let move_uri = ws.get_by_name("FB_Axis.MoveAbs").unwrap().uri.clone();
    let gvl_uri = ws.get_by_name("GVL_IO").unwrap().uri.clone();
    let cfg_uri = ws.get_by_name("ST_AxisConfig").unwrap().uri.clone();

    let open_uris = vec![main_uri.clone(), move_uri.clone(), gvl_uri.clone()];

    let out_links = ws.compute_links_between_open_windows(&open_uris, Some(&main_uri), "outgoing");
    assert_eq!(out_links.len(), 2);
    assert!(out_links.iter().all(|l| l.direction == "outgoing"));
    assert!(out_links
        .iter()
        .any(|l| l.target_uri == move_uri && l.anchor_range.is_some()));
    assert!(out_links
        .iter()
        .any(|l| l.target_uri == gvl_uri && l.anchor_range.is_some() && l.edge_kind == "gvlWrite"));
    assert!(!out_links
        .iter()
        .any(|l| l.target_uri == fb_uri || l.target_uri == cfg_uri));

    let in_links = ws.compute_links_between_open_windows(&open_uris, Some(&move_uri), "incoming");
    assert_eq!(in_links.len(), 1);
    assert_eq!(in_links[0].direction, "incoming");
    assert_eq!(in_links[0].source_uri, main_uri);

    let both_links = ws.compute_links_between_open_windows(&open_uris, Some(&gvl_uri), "both");
    assert_eq!(both_links.len(), 1);
    assert_eq!(both_links[0].direction, "incoming");
}

#[test]
fn links_parent_pou_to_open_child_members() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let fb_uri = ws.get_by_name("FB_Axis").unwrap().uri.clone();
    let move_uri = ws.get_by_name("FB_Axis.MoveAbs").unwrap().uri.clone();
    let open_uris = vec![fb_uri.clone(), move_uri.clone()];

    let both_links = ws.compute_links_between_open_windows(&open_uris, None, "both");
    assert!(
        both_links
            .iter()
            .any(|l| l.source_uri == fb_uri && l.target_uri == move_uri && l.anchor_range.is_none()),
        "expected FB_Axis -> FB_Axis.MoveAbs ownership link, got {:?}",
        both_links
    );

    let out_links = ws.compute_links_between_open_windows(&open_uris, Some(&fb_uri), "outgoing");
    assert_eq!(out_links.len(), 1);
    assert_eq!(out_links[0].direction, "outgoing");
    assert_eq!(out_links[0].source_uri, fb_uri);
    assert_eq!(out_links[0].target_uri, move_uri);

    let in_links = ws.compute_links_between_open_windows(&open_uris, Some(&move_uri), "incoming");
    assert_eq!(in_links.len(), 1);
    assert_eq!(in_links[0].direction, "incoming");
    assert_eq!(in_links[0].source_uri, fb_uri);
    assert_eq!(in_links[0].target_uri, move_uri);
}

#[test]
fn links_property_and_indirect_get_set_accessors() {
    let proj = TempProject::new_empty();
    let base = &proj.dir;
    fs::create_dir_all(base.join("POUs")).unwrap();
    fs::write(
        base.join("PropPlc.plcproj"),
        r#"<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <ItemGroup>
    <Compile Include="POUs\FB_PropOwner.TcPOU" />
  </ItemGroup>
</Project>"#,
    )
    .unwrap();
    fs::write(
        base.join("POUs").join("FB_PropOwner.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_PropOwner" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1}" SpecialFunc="None">
    <Declaration><![CDATA[FUNCTION_BLOCK FB_PropOwner
VAR
    _fSpeed : LREAL;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[]]></ST></Implementation>
    <Property Name="Speed" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2}">
      <Declaration><![CDATA[PROPERTY Speed : LREAL]]></Declaration>
      <Get Name="Get" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3}">
        <Declaration><![CDATA[]]></Declaration>
        <Implementation><ST><![CDATA[Speed := _fSpeed;]]></ST></Implementation>
      </Get>
      <Set Name="Set" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4}">
        <Declaration><![CDATA[]]></Declaration>
        <Implementation><ST><![CDATA[_fSpeed := Speed;]]></ST></Implementation>
      </Set>
    </Property>
  </POU>
</TcPlcObject>"#,
    )
    .unwrap();

    let mut ws = Workspace::new();
    ws.load_path(&base.join("PropPlc.plcproj"));

    let fb_uri = ws.get_by_name("FB_PropOwner").unwrap().uri.clone();
    let prop_uri = ws.get_by_name("FB_PropOwner.Speed").unwrap().uri.clone();
    let get_uri = ws.get_by_name("FB_PropOwner.Speed.Get").unwrap().uri.clone();
    let set_uri = ws.get_by_name("FB_PropOwner.Speed.Set").unwrap().uri.clone();

    // All open: FB -> Property, Property -> Get, Property -> Set (no redundant FB -> Get/Set).
    let all_open = vec![fb_uri.clone(), prop_uri.clone(), get_uri.clone(), set_uri.clone()];
    let all_links = ws.compute_links_between_open_windows(&all_open, None, "both");
    assert!(all_links.iter().any(|l| l.source_uri == fb_uri && l.target_uri == prop_uri && l.anchor_range.is_none()));
    assert!(all_links.iter().any(|l| l.source_uri == prop_uri && l.target_uri == get_uri && l.anchor_range.is_none()));
    assert!(all_links.iter().any(|l| l.source_uri == prop_uri && l.target_uri == set_uri && l.anchor_range.is_none()));
    assert!(!all_links.iter().any(|l| l.source_uri == fb_uri && l.target_uri == get_uri));
    assert!(!all_links.iter().any(|l| l.source_uri == fb_uri && l.target_uri == set_uri));

    // Intermediate Property closed: indirect FB -> Speed.Get link emitted with label "Speed.Get".
    let closed_prop = vec![fb_uri.clone(), get_uri.clone()];
    let indirect = ws.compute_links_between_open_windows(&closed_prop, None, "both");
    assert_eq!(indirect.len(), 1, "expected 1 indirect link, got {:?}", indirect);
    assert_eq!(indirect[0].source_uri, fb_uri);
    assert_eq!(indirect[0].target_uri, get_uri);
    assert_eq!(indirect[0].label, "Speed.Get");
    assert!(indirect[0].anchor_range.is_none());
}

#[test]
fn finds_project_wide_references_for_pou_method_and_member_variable() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let st_cfg = ws.get_by_name("ST_AxisConfig").unwrap();
    let cfg_refs = ws.find_references(&st_cfg.uri, -1, -1);
    assert!(cfg_refs.iter().any(|r| r.caller_name == "MAIN"));
    assert!(cfg_refs.iter().any(|r| r.caller_name == "FB_Axis"));

    let move_abs = ws.get_by_name("FB_Axis.MoveAbs").unwrap();
    let move_refs = ws.find_references(&move_abs.uri, -1, -1);
    assert_eq!(move_refs.len(), 1);
    assert_eq!(move_refs[0].caller_name, "MAIN");
    assert!(move_refs[0].snippet.contains("fbAxis.MoveAbs"));

    let fb_axis = ws.get_by_name("FB_Axis").unwrap();
    let (var_line, var_col) = find_line_col(&fb_axis.virtual_text, "_fActualPos : LREAL", "_fActualPos");
    let var_refs = ws.find_references(&fb_axis.uri, var_line as isize, var_col as isize);
    assert!(var_refs.iter().any(|r| r.caller_name == "FB_Axis"));
    assert!(var_refs.iter().any(|r| r.caller_name == "FB_Axis.MoveAbs"));
}

#[test]
fn finds_variable_references_separately_from_type_references() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let main_obj = ws.get_by_name("MAIN").unwrap();

    // 1. Variable name `stCfg` in `stCfg : ST_AxisConfig;` must ONLY match `MAIN`'s `stCfg`, NOT `FB_Axis.stConfig`
    let (cfg_var_line, cfg_var_col) =
        find_line_col(&main_obj.virtual_text, "stCfg  : ST_AxisConfig;", "stCfg");
    let st_cfg_var_refs =
        ws.find_references(&main_obj.uri, cfg_var_line as isize, cfg_var_col as isize);
    assert!(st_cfg_var_refs.iter().all(|r| r.caller_name == "MAIN"));
    assert!(st_cfg_var_refs
        .iter()
        .any(|r| r.snippet.contains("stCfg  : ST_AxisConfig")));
    assert!(st_cfg_var_refs
        .iter()
        .any(|r| r.snippet.contains("stCfg.fTargetPos")));

    // 2. Type name `ST_AxisConfig` in `stCfg : ST_AxisConfig;` must find BOTH `MAIN` and `FB_Axis`
    let (_, cfg_type_col) = find_line_col(
        &main_obj.virtual_text,
        "stCfg  : ST_AxisConfig;",
        "ST_AxisConfig",
    );
    let st_cfg_type_refs =
        ws.find_references(&main_obj.uri, cfg_var_line as isize, cfg_type_col as isize);
    assert!(st_cfg_type_refs.iter().any(|r| r.caller_name == "MAIN"));
    assert!(st_cfg_type_refs.iter().any(|r| r.caller_name == "FB_Axis"));

    // 3. FB instance `fbAxis` in `fbAxis : FB_Axis;` must find ONLY `MAIN`
    let (fb_var_line, fb_var_col) =
        find_line_col(&main_obj.virtual_text, "fbAxis : FB_Axis;", "fbAxis");
    let fb_var_refs =
        ws.find_references(&main_obj.uri, fb_var_line as isize, fb_var_col as isize);
    assert!(fb_var_refs.iter().all(|r| r.caller_name == "MAIN"));
    assert!(fb_var_refs
        .iter()
        .any(|r| r.snippet.contains("fbAxis : FB_Axis")));
    assert!(fb_var_refs
        .iter()
        .any(|r| r.snippet.contains("fbAxis.MoveAbs")));

    // 4. GVL member `bRunLight` in `GVL_IO.bRunLight` must find `GVL_IO` decl and `MAIN` usage, NOT `bEmergencyStop`
    let (gvl_var_line, gvl_var_col) =
        find_line_col(&main_obj.virtual_text, "GVL_IO.bRunLight", "bRunLight");
    let run_light_refs =
        ws.find_references(&main_obj.uri, gvl_var_line as isize, gvl_var_col as isize);
    assert!(run_light_refs.iter().any(|r| r.caller_name == "GVL_IO"));
    assert!(run_light_refs.iter().any(|r| r.caller_name == "MAIN"));
    assert!(!run_light_refs
        .iter()
        .any(|r| r.snippet.contains("bEmergencyStop")));

    // 5. STRUCT field `fTargetPos` in `stCfg.fTargetPos` must find `ST_AxisConfig` decl, `MAIN`, and `FB_Axis`
    let (fld_line, fld_col) =
        find_line_col(&main_obj.virtual_text, "stCfg.fTargetPos", "fTargetPos");
    let fld_refs = ws.find_references(&main_obj.uri, fld_line as isize, fld_col as isize);
    assert!(fld_refs.iter().any(|r| r.caller_name == "ST_AxisConfig"));
    assert!(fld_refs.iter().any(|r| r.caller_name == "MAIN"));
    assert!(fld_refs.iter().any(|r| r.caller_name == "FB_Axis"));
}

#[test]
fn inspects_variables_across_all_scopes() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let main_obj = ws.get_by_name("MAIN").unwrap();
    let fb_axis = ws.get_by_name("FB_Axis").unwrap();
    let move_abs = ws.get_by_name("FB_Axis.MoveAbs").unwrap();

    // 1. Local VAR with preceding /// docComment in MAIN
    let (line, col) = find_line_col(&main_obj.virtual_text, "fbAxis.MoveAbs", "fbAxis");
    let info = inspect_variable(&ws, &main_obj.uri, line, col).unwrap();
    assert_eq!(info.name, "fbAxis");
    assert_eq!(info.type_name, "FB_Axis");
    assert_eq!(info.scope, "VAR");
    assert_eq!(
        info.doc_comment.as_deref(),
        Some("Primary servo axis controller")
    );
    assert!(info.is_navigable);
    assert_eq!(info.type_target_uri.as_deref(), Some(fb_axis.uri.as_str()));

    // 2. STRUCT field with initial value and inline comment (stCfg.fTargetPos)
    let (line, col) = find_line_col(&main_obj.virtual_text, "stCfg.fTargetPos", "fTargetPos");
    let field_info = inspect_variable(&ws, &main_obj.uri, line, col).unwrap();
    assert_eq!(field_info.name, "fTargetPos");
    assert_eq!(field_info.type_name, "LREAL");
    assert_eq!(field_info.initial_value.as_deref(), Some("100.0"));
    assert!(field_info.scope.contains("STRUCT Field"));
    assert_eq!(
        field_info.doc_comment.as_deref(),
        Some("Target setpoint in mm")
    );

    // 3. GVL variable (GVL_IO.bEmergencyStop)
    let (line, col) = find_line_col(&main_obj.virtual_text, "GVL_IO.bEmergencyStop", "bEmergencyStop");
    let gvl_info = inspect_variable(&ws, &main_obj.uri, line, col).unwrap();
    assert_eq!(gvl_info.name, "bEmergencyStop");
    assert_eq!(gvl_info.type_name, "BOOL");
    assert!(gvl_info.scope.contains("VAR_GLOBAL"));
    assert_eq!(
        gvl_info.doc_comment.as_deref(),
        Some("Hardwired E-Stop input")
    );

    // 4. Inherited variable from FB_BaseAxis inside FB_Axis implementation (_bEnabled)
    let (line, col) = find_line_col(&fb_axis.virtual_text, "IF _bEnabled", "_bEnabled");
    let inh_info = inspect_variable(&ws, &fb_axis.uri, line, col).unwrap();
    assert_eq!(inh_info.name, "_bEnabled");
    assert_eq!(inh_info.initial_value.as_deref(), Some("FALSE"));
    assert!(inh_info.scope.contains("Inherited from FB_BaseAxis"));
    assert_eq!(inh_info.doc_comment.as_deref(), Some("Base enable latch"));

    // 5. Method VAR_INPUT (fPos in FB_Axis.MoveAbs)
    let (line, col) = find_line_col(&move_abs.virtual_text, "_fActualPos := fPos", "fPos");
    let arg_info = inspect_variable(&ws, &move_abs.uri, line, col).unwrap();
    assert_eq!(arg_info.name, "fPos");
    assert_eq!(arg_info.scope, "VAR_INPUT");
    assert_eq!(
        arg_info.doc_comment.as_deref(),
        Some("Target position input")
    );

    // 6. ENUM literal (E_AxisState.Moving)
    let (line, col) = find_line_col(&fb_axis.virtual_text, "E_AxisState.Moving", "Moving");
    let enum_info = inspect_variable(&ws, &fb_axis.uri, line, col).unwrap();
    assert_eq!(enum_info.name, "Moving");
    assert_eq!(enum_info.type_name, "E_AxisState");
    assert!(enum_info.scope.contains("ENUM Literal"));
}

#[test]
fn maps_virtual_lines_to_physical_xml_lines() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let fb_axis = ws.get_by_name("FB_Axis").unwrap();
    let raw_lines: Vec<String> = fs::read_to_string(&fb_axis.file_path)
        .unwrap()
        .lines()
        .map(|s| s.to_string())
        .collect();

    let impl_phys_line = fb_axis
        .line_map
        .physical_line_1based(fb_axis.implementation_start_line);
    assert!(raw_lines[impl_phys_line - 1].contains("Cyclic axis update"));

    let move_abs = ws.get_by_name("FB_Axis.MoveAbs").unwrap();
    let move_impl_phys = move_abs
        .line_map
        .physical_line_1based(move_abs.implementation_start_line);
    assert!(raw_lines[move_impl_phys - 1].contains("Move to absolute position"));
}

#[test]
fn handles_incremental_file_reload_and_deletion() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());
    assert_eq!(ws.get_all_root_objects().len(), 7);

    let new_pou = proj.dir.join("POUs").join("FB_Pump.TcPOU");
    fs::write(
        &new_pou,
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_Pump" Id="{88888888-8888-8888-8888-888888888888}" SpecialFunc="None">
    <Declaration><![CDATA[FUNCTION_BLOCK FB_Pump
VAR
    bRunning : BOOL := FALSE;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[bRunning := TRUE;]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    let changed = ws.reload_file(&new_pou);
    assert_eq!(changed.len(), 1);
    assert!(ws.get_by_name("FB_Pump").is_some());
    assert_eq!(ws.get_all_root_objects().len(), 8);

    fs::remove_file(&new_pou).unwrap();
    let removed = ws.remove_file(&new_pou);
    assert_eq!(removed.len(), 1);
    assert!(ws.get_by_name("FB_Pump").is_none());
    assert_eq!(ws.get_all_root_objects().len(), 7);
}

#[test]
fn dispatches_json_rpc_requests_end_to_end() {
    let proj = TempProject::new();
    let dispatcher = RpcDispatcher::new(None);

    let load_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "workspace/load",
        "params": { "path": proj.plcproj().to_string_lossy() }
    })
    .to_string();
    let load_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&load_req).unwrap()).unwrap();
    assert_eq!(load_resp["id"], 1);
    assert_eq!(load_resp["result"]["rootCount"], 7);
    let summary_objs = load_resp["result"]["objects"].as_array().unwrap();
    assert!(summary_objs.iter().any(|o| {
        o["qualifiedName"] == "FB_Axis.MoveAbs"
            && o["kind"] == "Method"
            && o["parentQualifiedName"] == "FB_Axis"
    }));
    assert!(summary_objs.iter().any(|o| {
        o["qualifiedName"] == "FB_BaseAxis.Enable"
            && o["kind"] == "Method"
            && o["parentQualifiedName"] == "FB_BaseAxis"
    }));
    assert_eq!(load_resp["result"]["workspaceName"], "SamplePlc.plcproj");
    assert!(!load_resp["result"]["workspacePath"]
        .as_str()
        .unwrap_or("")
        .is_empty());

    let overview_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "workspace/getOverview",
        "params": {}
    })
    .to_string();
    let overview_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&overview_req).unwrap()).unwrap();
    assert_eq!(overview_resp["result"]["CLASS_TYPE"], "File");
    assert_eq!(overview_resp["result"]["parts"].as_array().unwrap().len(), 7);

    let expand_req = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "graph/autoExpand",
        "params": { "uriOrName": "MAIN", "depth": 2 }
    })
    .to_string();
    let expand_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&expand_req).unwrap()).unwrap();
    assert!(expand_resp["result"]["nodes"].as_array().unwrap().len() >= 4);
}

fn main_uri(ws: &Workspace) -> String {
    ws.get_by_name("MAIN").unwrap().uri.clone()
}

fn move_abs_anchor_line(ws: &Workspace) -> usize {
    let main = main_uri(ws);
    let move_abs = ws.get_by_name("FB_Axis.MoveAbs").unwrap().uri.clone();
    let links = ws.compute_links_between_open_windows(&[main.clone(), move_abs.clone()], None, "outgoing");
    let link = links
        .iter()
        .find(|l| l.source_uri.eq_ignore_ascii_case(&main) && l.target_uri.eq_ignore_ascii_case(&move_abs))
        .expect("MAIN -> MoveAbs link");
    link.anchor_range.as_ref().expect("anchor range")[0].line
}

#[test]
fn on_save_sync_reparses_only_saved_file_and_shifts_anchor_lines() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());
    let anchor_before = move_abs_anchor_line(&ws);

    // Simulate Ctrl+S after inserting 3 code lines before the MoveAbs call
    let main_path = proj.dir.join("POUs").join("MAIN.TcPOU");
    let original = fs::read_to_string(&main_path).unwrap();
    let edited = original.replace(
        "    fbAxis.MoveAbs(",
        "    stCfg.fVelocity := 1.0;\n    stCfg.fVelocity := 2.0;\n    stCfg.fVelocity := 3.0;\n    fbAxis.MoveAbs(",
    );
    fs::write(&main_path, edited).unwrap();

    let payload = sync_paths(&mut ws, std::slice::from_ref(&main_path)).expect("payload");
    assert_eq!(payload.changed_uris.len(), 1);
    assert!(payload.removed_uris.is_empty());
    assert!(payload.failed_files.is_empty());
    assert_eq!(payload.changed_files.len(), 1);
    assert_eq!(payload.summary, "Synced: MAIN");
    assert_eq!(payload.outlines.len(), 1);
    let json = serde_json::to_string(&payload).unwrap();
    assert!(json.contains("stCfg.fVelocity := 3.0;"));
    assert!(json.contains("\"changedFiles\""));
    assert_eq!(move_abs_anchor_line(&ws), anchor_before + 3);
    assert_eq!(ws.get_all_root_objects().len(), 7);
}

#[test]
fn on_save_sync_keeps_last_good_symbols_for_invalid_xml_and_reports_removed_members() {
    let proj = TempProject::new();
    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());
    let main = main_uri(&ws);

    // Half-written / invalid XML must not wipe the indexed symbol
    let main_path = proj.dir.join("POUs").join("MAIN.TcPOU");
    fs::write(&main_path, "<TcPlcObject><POU Name=\"MAIN\"><Declaration><![CDATA[PROGRAM MAIN").unwrap();
    let payload = sync_paths(&mut ws, std::slice::from_ref(&main_path)).expect("payload");
    assert_eq!(payload.failed_files.len(), 1);
    assert!(payload.changed_uris.is_empty());
    assert!(payload.removed_uris.is_empty());
    assert!(payload.summary.starts_with("Sync skipped: MAIN.TcPOU"));
    assert!(ws.get_by_uri(&main).is_some());

    // Deleting a method inside a saved FB reports the member URI as removed
    let fb_path = proj.dir.join("POUs").join("FB_Axis.TcPOU");
    let move_abs = ws.get_by_name("FB_Axis.MoveAbs").unwrap().uri.clone();
    let fb_xml = fs::read_to_string(&fb_path).unwrap();
    let start = fb_xml.find("    <Method Name=\"MoveAbs\"").unwrap();
    let end = fb_xml.find("</Method>").unwrap() + "</Method>\n".len();
    let stripped = format!("{}{}", &fb_xml[..start], &fb_xml[end..]);
    fs::write(&fb_path, stripped).unwrap();
    let payload = sync_paths(&mut ws, &[fb_path]).expect("payload");
    assert!(payload.removed_uris.iter().any(|u| u.eq_ignore_ascii_case(&move_abs)));
    assert!(ws.get_by_name("FB_Axis.MoveAbs").is_none());
    assert_eq!(payload.summary, "Synced: FB_Axis");
}

#[test]
fn sync_files_rpc_and_fs_event_coalesce_into_single_notification() {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    let proj = TempProject::new();
    let received: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&received);
    let notifier: NotificationCallback = Arc::new(move |payload| {
        sink.lock().unwrap().push(serde_json::to_value(payload).unwrap());
    });
    let dispatcher = RpcDispatcher::new(Some(notifier));

    let load_req = json!({
        "jsonrpc": "2.0", "id": 1, "method": "workspace/load",
        "params": { "path": proj.plcproj().to_string_lossy() }
    })
    .to_string();
    dispatcher.handle_line(&load_req).unwrap();
    std::thread::sleep(Duration::from_millis(200));
    received.lock().unwrap().clear();

    // One Ctrl+S = file-system write event + host RDT OnAfterSave notification (no id)
    let main_path = proj.dir.join("POUs").join("MAIN.TcPOU");
    let edited = fs::read_to_string(&main_path)
        .unwrap()
        .replace("GVL_IO.bRunLight := TRUE;", "GVL_IO.bRunLight := FALSE;");
    fs::write(&main_path, edited).unwrap();
    let sync_req = json!({
        "jsonrpc": "2.0", "method": "workspace/syncFiles",
        "params": { "paths": [main_path.to_string_lossy()] }
    })
    .to_string();
    assert!(dispatcher.handle_line(&sync_req).is_none());

    std::thread::sleep(Duration::from_millis(1200));
    let batches = received.lock().unwrap().clone();
    assert_eq!(batches.len(), 1, "expected exactly one coalesced objectsUpdated batch: {:?}", batches);
    assert_eq!(batches[0]["summary"], "Synced: MAIN");
    assert!(batches[0]["outlines"].to_string().contains("GVL_IO.bRunLight := FALSE;"));
}

#[test]
fn resolves_active_member_outline_from_ide_tab_hints() {
    let proj = TempProject::new();
    let fb_path = proj.dir.join("POUs").join("FB_Axis.TcPOU");
    let fb_xml = fs::read_to_string(&fb_path).unwrap().replace(
        "  </POU>",
        r#"    <Property Name="TargetPos" Id="{55555555-5555-5555-5555-555555555557}">
      <Declaration><![CDATA[PROPERTY TargetPos : LREAL]]></Declaration>
      <Get Name="Get" Id="{55555555-5555-5555-5555-555555555558}">
        <Declaration><![CDATA[VAR END_VAR]]></Declaration>
        <Implementation><ST><![CDATA[TargetPos := _fActualPos;]]></ST></Implementation>
      </Get>
    </Property>
    <Action Name="Act_Reset" Id="{55555555-5555-5555-5555-555555555559}">
      <Implementation><ST><![CDATA[_fActualPos := 0.0;]]></ST></Implementation>
    </Action>
  </POU>"#,
    );
    fs::write(&fb_path, fb_xml).unwrap();

    let dispatcher = RpcDispatcher::new(None);
    let load_req = json!({
        "jsonrpc": "2.0", "id": 1, "method": "workspace/load",
        "params": { "path": proj.plcproj().to_string_lossy() }
    })
    .to_string();
    dispatcher.handle_line(&load_req).unwrap();

    let cases = [
        ("MoveAbs", "FB_Axis.MoveAbs"),
        ("MoveAbs* ", "FB_Axis.MoveAbs"),
        ("MoveAbs (METHOD)*", "FB_Axis.MoveAbs"),
        ("MoveAbs [METH]", "FB_Axis.MoveAbs"),
        ("MoveAbs [Read Only]", "FB_Axis.MoveAbs"),
        ("FB_Axis.TcPOU [MoveAbs]", "FB_Axis.MoveAbs"),
        ("TargetPos (PROPERTY)", "FB_Axis.TargetPos"),
        ("TargetPos.Get", "FB_Axis.TargetPos.Get"),
        ("Act_Reset (ACTION)", "FB_Axis.Act_Reset"),
        ("UnknownTab", "FB_Axis"),
    ];

    for (idx, (hint, expected)) in cases.iter().enumerate() {
        let req = json!({
            "jsonrpc": "2.0",
            "id": idx + 2,
            "method": "symbol/getOutline",
            "params": { "uriOrName": fb_path.to_string_lossy(), "memberHint": hint }
        })
        .to_string();
        let resp: serde_json::Value =
            serde_json::from_str(&dispatcher.handle_line(&req).unwrap()).unwrap();
        assert_eq!(
            resp["result"]["displayText"], *expected,
            "hint '{}' should resolve to '{}'",
            hint, expected
        );
    }

    // Multiple ordered memberHints skip Visualizer caption and match valid member
    let multi_req = json!({
        "jsonrpc": "2.0",
        "id": 99,
        "method": "symbol/getOutline",
        "params": {
            "uriOrName": fb_path.to_string_lossy(),
            "memberHints": ["TwinCAT Source Code Visualizer", "FB_Axis.MoveAbs"]
        }
    })
    .to_string();
    let multi_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&multi_req).unwrap()).unwrap();
    assert_eq!(multi_resp["result"]["displayText"], "FB_Axis.MoveAbs");

    // Empty uriOrName resolves via qualified memberHints across workspace
    let qname_req = json!({
        "jsonrpc": "2.0",
        "id": 100,
        "method": "symbol/getOutline",
        "params": {
            "uriOrName": "",
            "memberHints": ["FB_Axis.TargetPos.Get"]
        }
    })
    .to_string();
    let qname_resp: serde_json::Value =
        serde_json::from_str(&dispatcher.handle_line(&qname_req).unwrap()).unwrap();
    assert_eq!(qname_resp["result"]["displayText"], "FB_Axis.TargetPos.Get");
}

#[test]
fn preserves_specific_gvl_write_labels_nested_struct_writes_and_multiline_headers() {
    let proj = TempProject::new();
    let dir = &proj.dir;

    // Add a POU with multi-line EXTENDS/IMPLEMENTS and NO VAR block.
    fs::write(
        dir.join("POUs").join("FB_NoVarDerived.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_NoVarDerived" Id="{99999999-9999-9999-9999-999999999991}" SpecialFunc="None">
    <Declaration><![CDATA[FUNCTION_BLOCK FB_NoVarDerived
    EXTENDS FB_BaseAxis
    IMPLEMENTS I_Axis]]></Declaration>
    <Implementation><ST><![CDATA[]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    // Update GVL_IO with a nested struct field and MAIN to write to it as well.
    fs::write(
        dir.join("GVLs").join("GVL_IO.TcGVL"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <GVL Name="GVL_IO" Id="{33333333-3333-3333-3333-333333333333}">
    <Declaration><![CDATA[{attribute 'qualified_only'}
VAR_GLOBAL
    bEmergencyStop AT %I* : BOOL;
    bRunLight      AT %Q* : BOOL := FALSE;
    stCfg                 : ST_AxisConfig;
END_VAR]]></Declaration>
  </GVL>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("POUs").join("PRG_NestedWrite.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="PRG_NestedWrite" Id="{99999999-9999-9999-9999-999999999992}" SpecialFunc="None">
    <Declaration><![CDATA[PROGRAM PRG_NestedWrite
VAR
    fbAxis : FB_Axis;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[IF NOT GVL_IO.bEmergencyStop THEN
    GVL_IO.stCfg.fTargetPos := 12.5;
END_IF]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    let plcproj = fs::read_to_string(proj.plcproj()).unwrap().replace(
        "<Compile Include=\"POUs\\MAIN.TcPOU\" />",
        "<Compile Include=\"POUs\\MAIN.TcPOU\" />\n    <Compile Include=\"POUs\\FB_NoVarDerived.TcPOU\" />\n    <Compile Include=\"POUs\\PRG_NestedWrite.TcPOU\" />",
    );
    fs::write(proj.plcproj(), plcproj).unwrap();

    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let main_uri = ws.get_by_name("MAIN").unwrap().uri.clone();
    let fb_axis_uri = ws.get_by_name("FB_Axis").unwrap().uri.clone();
    let fb_base_uri = ws.get_by_name("FB_BaseAxis").unwrap().uri.clone();
    let i_axis_uri = ws.get_by_name("I_Axis").unwrap().uri.clone();
    let gvl_uri = ws.get_by_name("GVL_IO").unwrap().uri.clone();
    let no_var_uri = ws.get_by_name("FB_NoVarDerived").unwrap().uri.clone();
    let nested_uri = ws.get_by_name("PRG_NestedWrite").unwrap().uri.clone();

    let links = ws.compute_links_between_open_windows(
        &[
            main_uri.clone(),
            fb_axis_uri.clone(),
            fb_base_uri.clone(),
            i_axis_uri.clone(),
            gvl_uri.clone(),
            no_var_uri.clone(),
            nested_uri.clone(),
        ],
        None,
        "both",
    );

    let main_to_fb = links
        .iter()
        .find(|l| l.source_uri == main_uri && l.target_uri == fb_axis_uri)
        .expect("MAIN -> FB_Axis link");
    assert_eq!(main_to_fb.label, "fbAxis");
    assert_eq!(main_to_fb.edge_kind, "call");

    let main_to_gvl = links
        .iter()
        .find(|l| l.source_uri == main_uri && l.target_uri == gvl_uri)
        .expect("MAIN -> GVL_IO link");
    assert_eq!(main_to_gvl.edge_kind, "gvlWrite");
    assert_eq!(main_to_gvl.label, "GVL_IO.bRunLight");

    let no_var_to_base = links
        .iter()
        .find(|l| l.source_uri == no_var_uri && l.target_uri == fb_base_uri)
        .expect("FB_NoVarDerived -> FB_BaseAxis link");
    assert_eq!(no_var_to_base.edge_kind, "extends");
    assert_eq!(no_var_to_base.label, "EXTENDS");

    let no_var_to_itf = links
        .iter()
        .find(|l| l.source_uri == no_var_uri && l.target_uri == i_axis_uri)
        .expect("FB_NoVarDerived -> I_Axis link");
    assert_eq!(no_var_to_itf.edge_kind, "implements");
    assert_eq!(no_var_to_itf.label, "IMPLEMENTS");

    let nested_to_gvl = links
        .iter()
        .find(|l| l.source_uri == nested_uri && l.target_uri == gvl_uri)
        .expect("PRG_NestedWrite -> GVL_IO link");
    assert_eq!(nested_to_gvl.edge_kind, "gvlWrite");
    assert_eq!(nested_to_gvl.label, "GVL_IO.stCfg.fTargetPos");

    let nested_expand = ws.build_auto_expand_graph("PRG_NestedWrite", 1).unwrap();
    let expand_gvl = nested_expand
        .edges
        .iter()
        .find(|e| e.source_uri == nested_uri && e.target_uri == gvl_uri)
        .expect("autoExpand PRG_NestedWrite -> GVL_IO edge");
    assert_eq!(expand_gvl.edge_kind, "gvlWrite");
    assert_eq!(expand_gvl.label, "GVL_IO.stCfg.fTargetPos");
}

#[test]
fn parses_extends_implements_pragmas_and_dut_kinds_after_leading_block_comments() {
    let proj = TempProject::new();
    let dir = &proj.dir;

    fs::write(
        dir.join("POUs").join("FB_Cylinder.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_Cylinder" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1}" SpecialFunc="None">
    <Declaration><![CDATA[(*
  Leading banner mentioning VAR, STRUCT, and I_Axis
  across multiple lines
*)
{attribute 'call_after_init'}
FUNCTION_BLOCK FB_Cylinder IMPLEMENTS I_Axis
VAR_INPUT
    bExtend : BOOL;
END_VAR]]></Declaration>
    <Implementation><ST><![CDATA[]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("POUs").join("FB_CylinderDiag.TcPOU"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="FB_CylinderDiag" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2}" SpecialFunc="None">
    <Declaration><![CDATA[(*
  Diagnostics referencing FB_Cylinder in a leading comment
  plus VAR text inside comment
*)
FUNCTION_BLOCK FB_CylinderDiag EXTENDS FB_Cylinder]]></Declaration>
    <Implementation><ST><![CDATA[SUPER^.bExtend := TRUE;]]></ST></Implementation>
  </POU>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("GVLs").join("GVL_Commented.TcGVL"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <GVL Name="GVL_Commented" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3}">
    <Declaration><![CDATA[(* Header comment *)
{attribute 'qualified_only'}
VAR_GLOBAL
    bFlag : BOOL;
END_VAR]]></Declaration>
  </GVL>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("DUTs").join("T_AliasStr.TcDUT"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <DUT Name="T_AliasStr" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4}">
    <Declaration><![CDATA[(* Comment with (parens) *)
TYPE T_AliasStr : STRING(80);
END_TYPE]]></Declaration>
  </DUT>
</TcPlcObject>
"#,
    )
    .unwrap();

    fs::write(
        dir.join("DUTs").join("E_CommentedEnum.TcDUT"),
        r#"<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <DUT Name="E_CommentedEnum" Id="{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa5}">
    <Declaration><![CDATA[(* Looks like STRUCT inside comment *)
TYPE E_CommentedEnum :
(
    Idle := 0,
    Run := 1
);
END_TYPE]]></Declaration>
  </DUT>
</TcPlcObject>
"#,
    )
    .unwrap();

    let mut ws = Workspace::new();
    ws.load_path(&proj.plcproj());

    let cyl = ws.get_by_name("FB_Cylinder").expect("FB_Cylinder");
    assert_eq!(cyl.kind, tc_visualizer_core::adapters::PlcObjectKind::FunctionBlock);
    assert_eq!(cyl.implements_types, vec!["I_Axis".to_string()]);
    assert_eq!(cyl.header_end_line, 5);
    assert!(cyl.pragmas.iter().any(|p| p.contains("call_after_init")));
    let cyl_outline = ws.build_symbol_outline(cyl);
    assert!(cyl_outline
        .attributes
        .iter()
        .any(|a| a.kind == "IMPLEMENTS I_Axis"));

    let cyl_uri = cyl.uri.clone();
    // F12 directly on `I_Axis` after IMPLEMENTS resolves to I_Axis
    let cyl_impl_line = 5;
    let cyl_impl_col = "FUNCTION_BLOCK FB_Cylinder IMPLEMENTS ".len() + 1;
    match ws.resolve_definition_at(&cyl_uri, cyl_impl_line, cyl_impl_col, -1, -1) {
        tc_visualizer_core::semantic::workspace::ResolveDefinitionOutcome::Found(outlines) => {
            assert_eq!(outlines[0].display_text, "I_Axis");
        }
        _ => panic!("Expected F12 on IMPLEMENTS I_Axis to resolve to I_Axis"),
    }

    let diag = ws.get_by_name("FB_CylinderDiag").expect("FB_CylinderDiag");
    let diag_uri = diag.uri.clone();
    assert_eq!(diag.extends_type.as_deref(), Some("FB_Cylinder"));
    assert_eq!(diag.header_end_line, 4);

    let expand_diag = ws.build_auto_expand_graph("FB_CylinderDiag", 1).unwrap();
    let diag_to_cyl = expand_diag
        .edges
        .iter()
        .find(|e| e.source_uri == diag_uri && e.target_uri == cyl_uri)
        .expect("EXTENDS edge");
    assert_eq!(diag_to_cyl.edge_kind, "extends");
    assert_eq!(diag_to_cyl.label, "EXTENDS");
    let diag_anchor = diag_to_cyl.anchor_range.expect("EXTENDS anchor");
    assert_eq!(diag_anchor[0].line, 4);
    assert_eq!(
        diag_anchor[0].character,
        "FUNCTION_BLOCK FB_CylinderDiag EXTENDS ".len()
    );

    let itf_uri = ws.get_by_name("I_Axis").expect("I_Axis").uri.clone();
    let links = ws.compute_links_between_open_windows(
        &[diag_uri.clone(), cyl_uri.clone(), itf_uri.clone()],
        None,
        "both",
    );
    let link_ext = links
        .iter()
        .find(|l| l.source_uri == diag_uri && l.target_uri == cyl_uri)
        .expect("link EXTENDS");
    assert_eq!(link_ext.edge_kind, "extends");
    assert_eq!(link_ext.label, "EXTENDS");
    let link_imp = links
        .iter()
        .find(|l| l.source_uri == cyl_uri && l.target_uri == itf_uri)
        .expect("link IMPLEMENTS");
    assert_eq!(link_imp.edge_kind, "implements");
    assert_eq!(link_imp.label, "IMPLEMENTS");
    assert_eq!(link_imp.anchor_range.unwrap()[0].line, 5);

    let gvl = ws.get_by_name("GVL_Commented").expect("GVL_Commented");
    assert!(gvl.pragmas.iter().any(|p| p.contains("qualified_only")));

    let alias = ws.get_by_name("T_AliasStr").expect("T_AliasStr");
    assert_eq!(alias.kind, tc_visualizer_core::adapters::PlcObjectKind::Alias);

    let enum_dut = ws.get_by_name("E_CommentedEnum").expect("E_CommentedEnum");
    assert_eq!(enum_dut.kind, tc_visualizer_core::adapters::PlcObjectKind::Enum);
}
