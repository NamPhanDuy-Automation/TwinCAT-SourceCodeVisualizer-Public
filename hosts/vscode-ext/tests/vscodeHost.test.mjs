import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { describe, it } from "node:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const require = createRequire(import.meta.url);
const { ActivityBarLauncher } = require("../out/activityLauncher.js");
const {
  ALLOWED_SIDECAR_METHODS,
  isAllowedWebviewMethod,
  isHostReservedId,
  isPlainTextTwinCatSource,
  isSupportedTwinCatProject,
  isSupportedTwinCatSource,
  normalizePathKey,
  resolveSidecarBinaryPath,
} = require("../out/constants.js");
const { SidecarClient } = require("../out/sidecarClient.js");
const {
  FileObjectIndex,
  fileUriToFsPath,
  filterSyncablePaths,
  resolveTargetPhysicalPosition,
} = require("../out/documentIndex.js");
const {
  buildWebviewHtml,
  classifyWebviewMessage,
  getSnapshotStorageKey,
  pickPreferredProjectInFolder,
  resolveThemeClass,
} = require("../out/webviewProtocol.js");

function createMockSidecarScript() {
  return `(() => {
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const mode = process.argv[1] || "normal";

    if (mode === "stderr_crash") {
      process.stderr.write("fatal mock boom\\n");
      setTimeout(() => process.exit(42), 20);
      return;
    }

    rl.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.method === "test/echo") {
        // Split response across two stdout chunks to test NDJSON buffering.
        const out = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.params } }) + "\\n";
        const split = Math.floor(out.length / 2);
        process.stdout.write(out.slice(0, split));
        setTimeout(() => process.stdout.write(out.slice(split)), 10);
      } else if (msg.method === "test/error") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "bad param" }
        }) + "\\n");
      } else if (msg.method === "test/notify") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          method: "workspace/objectsUpdated",
          params: { changedUris: ["file:///A.TcPOU"] }
        }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
      } else if (msg.method === "test/hang") {
        // Intentionally never respond.
      } else if (msg.method === "workspace/unload") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { unloaded: true } }) + "\\n");
        setTimeout(() => process.exit(0), 5);
      } else if (msg.method === "webview/ping") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pong: true } }) + "\\n");
      } else if (msg.method === "test/crash_after_req") {
        process.stderr.write("crashed on request\\n");
        process.exit(7);
      }
    });
  })();`;
}

describe("constants", () => {
  it("recognizes Classic and PLC++ source/project extensions case-insensitively", () => {
    assert.equal(isSupportedTwinCatSource("C:\\proj\\FB_Axis.TcPOU"), true);
    assert.equal(isSupportedTwinCatSource("C:\\proj\\types.tcdut"), true);
    assert.equal(isSupportedTwinCatSource("C:\\proj\\Main.PLC"), true);
    assert.equal(isSupportedTwinCatSource("C:\\proj\\helper.st"), true);
    assert.equal(isSupportedTwinCatSource("C:\\proj\\notes.md"), false);

    assert.equal(isPlainTextTwinCatSource("Main.plc"), true);
    assert.equal(isPlainTextTwinCatSource("Lib.ST"), true);
    assert.equal(isPlainTextTwinCatSource("FB_Axis.TcPOU"), false);

    assert.equal(isSupportedTwinCatProject("App.sln"), true);
    assert.equal(isSupportedTwinCatProject("App.tsproj"), true);
    assert.equal(isSupportedTwinCatProject("Plc.plcproj"), true);
    assert.equal(isSupportedTwinCatProject("Plc.TPPROJ"), true);
    assert.equal(isSupportedTwinCatProject("App.csproj"), false);
  });

  it("enforces exact ALLOWED_SIDECAR_METHODS allowlist and host_ ID guard", () => {
    assert.equal(ALLOWED_SIDECAR_METHODS.size, 10);
    assert.equal(isAllowedWebviewMethod("symbol/getOutline"), true);
    assert.equal(isAllowedWebviewMethod("symbol/toPhysicalLine"), true);
    assert.equal(isAllowedWebviewMethod("workspace/load"), false);
    assert.equal(isAllowedWebviewMethod("workspace/unload"), false);
    assert.equal(isAllowedWebviewMethod("workspace/syncFiles"), false);

    assert.equal(isHostReservedId("host_1"), true);
    assert.equal(isHostReservedId("host_abc"), true);
    assert.equal(isHostReservedId("1"), false);
    assert.equal(isHostReservedId(1), false);
    assert.equal(isHostReservedId(null), false);
  });

  it("normalizes Windows verbatim/UNC/trailing-slash paths and resolves binary names by platform", () => {
    assert.equal(
      normalizePathKey("\\\\?\\C:\\Dev\\Plc\\", "win32"),
      "c:\\dev\\plc"
    );
    assert.equal(
      normalizePathKey("\\\\?\\UNC\\Server\\Share\\Proj\\", "win32"),
      "\\\\server\\share\\proj"
    );
    assert.equal(
      normalizePathKey("C:/Dev/Plc/MAIN.TcPOU", "win32"),
      "c:\\dev\\plc\\main.tcpou"
    );
    assert.equal(
      resolveSidecarBinaryPath("C:\\ext", "win32"),
      path.join("C:\\ext", "bin", "tc-visualizer-core.exe")
    );
    assert.equal(
      resolveSidecarBinaryPath("/opt/ext", "linux"),
      path.join("/opt/ext", "bin", "tc-visualizer-core")
    );
    assert.equal(
      resolveSidecarBinaryPath("/opt/ext", "darwin"),
      path.join("/opt/ext", "bin", "tc-visualizer-core")
    );
  });
});

describe("SidecarClient", () => {
  it("handles chunked NDJSON framing, isolates host_ calls, and relays Webview/notifications", async () => {
    const client = new SidecarClient(process.execPath, {
      args: ["-e", createMockSidecarScript(), "normal"],
    });
    const relayed = [];
    client.onRawMessage((line) => relayed.push(JSON.parse(line)));
    client.start();

    try {
      const echo = await client.call("test/echo", { text: "xin chào" });
      assert.deepEqual(echo, { echoed: { text: "xin chào" } });
      assert.equal(relayed.length, 0);

      const notifyRes = await client.call("test/notify");
      assert.deepEqual(notifyRes, { ok: true });
      assert.equal(relayed.length, 1);
      assert.equal(relayed[0].method, "workspace/objectsUpdated");

      const sent = client.sendRawJson(
        JSON.stringify({ jsonrpc: "2.0", id: "wv-1", method: "webview/ping", params: {} })
      );
      assert.equal(sent, true);

      // Multiline payload must be rejected to protect NDJSON framing.
      assert.equal(client.sendRawJson('{"a":1}\n{"b":2}'), false);

      await new Promise((resolve) => setTimeout(resolve, 40));
      const pingResp = relayed.find((m) => m.id === "wv-1");
      assert.deepEqual(pingResp?.result, { pong: true });
    } finally {
      await client.unloadAndDispose();
      assert.equal(client.isRunning, false);
    }
  });

  it("propagates RPC errors and rejects timed-out host calls", async () => {
    const client = new SidecarClient(process.execPath, {
      args: ["-e", createMockSidecarScript(), "normal"],
    });
    client.start();

    try {
      await assert.rejects(() => client.call("test/error"), /bad param/);
      await assert.rejects(() => client.call("test/hang", {}, 50), /timed out after 50ms/);
    } finally {
      client.dispose();
    }
  });

  it("faults pending calls with stderr tail and fires onExit when process crashes", async () => {
    const client = new SidecarClient(process.execPath, {
      args: ["-e", createMockSidecarScript(), "normal"],
    });
    let exitReason = "";
    const exited = new Promise((resolve) => {
      client.onExit((reason) => {
        exitReason = reason;
        resolve(reason);
      });
    });
    client.start();

    await assert.rejects(
      () => client.call("test/crash_after_req"),
      /crashed on request/
    );
    await exited;
    assert.match(exitReason, /crashed on request/);
    assert.equal(client.isRunning, false);
    client.dispose();
  });
});

describe("documentIndex", () => {
  it("maps dirty TwinCAT files to objectIds and ignores non-TwinCAT files", () => {
    const idx = new FileObjectIndex();
    idx.updateFromSummary({
      objects: [
        { uri: "file:///C:/Proj/FB_Axis.TcPOU", filePath: "C:\\Proj\\FB_Axis.TcPOU" },
        { uri: "file:///C:/Proj/FB_Axis.TcPOU#MoveAbs", filePath: "C:\\Proj\\FB_Axis.TcPOU" },
        { uri: "file:///C:/Proj/Main.plc#Main_type", filePath: "C:\\Proj\\Main.plc" },
      ],
    });

    const first = idx.computeDirtyState([
      "c:\\proj\\fb_axis.tcpou",
      "C:\\Proj\\README.md",
      "C:\\Proj\\App.cs",
      "C:\\Proj\\Main.plc",
    ]);
    assert.equal(first.payload.dirtyFiles.length, 2);
    assert.deepEqual(first.payload.dirtyObjectIds, [
      "file:///C:/Proj/FB_Axis.TcPOU",
      "file:///C:/Proj/FB_Axis.TcPOU#MoveAbs",
      "file:///C:/Proj/Main.plc#Main_type",
    ]);

    const second = idx.computeDirtyState([
      "C:\\Proj\\Main.plc",
      "C:\\Proj\\FB_Axis.TcPOU",
    ]);
    assert.equal(first.fingerprint, second.fingerprint);
  });

  it("updates index on objectsUpdated and prunes empty file buckets", () => {
    const idx = new FileObjectIndex();
    idx.updateFromSummary({
      objects: [
        { uri: "file:///C:/Proj/A.TcPOU", filePath: "C:\\Proj\\A.TcPOU" },
      ],
    });
    idx.updateFromObjectsUpdated({
      removedUris: ["file:///C:/Proj/A.TcPOU"],
      outlines: [
        { uri: "file:///C:/Proj/B.TcPOU", physicalFilePath: "C:\\Proj\\B.TcPOU" },
      ],
    });

    assert.deepEqual(idx.getObjectIdsForFile("C:\\Proj\\A.TcPOU"), []);
    assert.deepEqual(idx.getObjectIdsForFile("C:\\Proj\\B.TcPOU"), ["file:///C:/Proj/B.TcPOU"]);
  });

  it("decodes file URIs, UNC paths, and preserves # in raw directory names", () => {
    assert.equal(
      fileUriToFsPath("file:///C:/Dev/My%20Proj/FB_Axis.TcPOU#MoveAbs", "win32"),
      "C:\\Dev\\My Proj\\FB_Axis.TcPOU"
    );
    assert.equal(
      fileUriToFsPath("file:////server/share/Main.plc#CL_Base", "win32"),
      "\\\\server\\share\\Main.plc"
    );
    assert.equal(
      fileUriToFsPath("C:\\Dev\\C#_Plc\\MAIN.TcPOU#MoveAbs", "win32"),
      "C:\\Dev\\C#_Plc\\MAIN.TcPOU"
    );
  });

  it("resolves target physical position from fallback line or symbol/toPhysicalLine", () => {
    assert.deepEqual(
      resolveTargetPhysicalPosition(
        { filePath: "C:\\Proj\\FB_Axis.TcPOU", physicalLine: 42, physicalColumn: 5 },
        "file:///C:/Proj/FB_Axis.TcPOU#MoveAbs",
        10,
        "win32"
      ),
      { filePath: "C:\\Proj\\FB_Axis.TcPOU", line0: 10, col0: 0 }
    );
    assert.deepEqual(
      resolveTargetPhysicalPosition(
        { filePath: "C:\\Proj\\FB_Axis.TcPOU", physicalLine: 42, physicalColumn: 5 },
        "file:///C:/Proj/FB_Axis.TcPOU#MoveAbs",
        0,
        "win32"
      ),
      { filePath: "C:\\Proj\\FB_Axis.TcPOU", line0: 41, col0: 4 }
    );
    assert.deepEqual(
      resolveTargetPhysicalPosition(
        null,
        "file:///C:/Proj/Main.plc#CL_Base",
        0,
        "win32"
      ),
      { filePath: "C:\\Proj\\Main.plc", line0: 0, col0: 0 }
    );
  });

  it("filters syncable TwinCAT source and project files with deduplication", () => {
    const out = filterSyncablePaths([
      "C:\\Proj\\FB_Axis.TcPOU",
      "c:\\proj\\fb_axis.tcpou",
      "C:\\Proj\\Main.plc",
      "C:\\Proj\\App.tpproj",
      "C:\\Proj\\README.md",
      "C:\\Proj\\diagram.json",
    ]);
    assert.deepEqual(out, [
      "C:\\Proj\\FB_Axis.TcPOU",
      "C:\\Proj\\Main.plc",
      "C:\\Proj\\App.tpproj",
    ]);
  });
});

describe("webviewProtocol", () => {
  it("rewrites CSP and relative asset URLs in index.html", () => {
    const raw = `<!DOCTYPE html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self';" />
    <link rel="stylesheet" href="./assets/app.css" />
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="./assets/app.js"></script>
  </body>
</html>`;
    const html = buildWebviewHtml(raw, "vscode-webview://abc", (rel) => `vscode-webview://abc/${rel}`);
    assert.match(html, /script-src vscode-webview:\/\/abc;/);
    assert.match(html, /connect-src 'none';/);
    assert.match(html, /href="vscode-webview:\/\/abc\/assets\/app\.css"/);
    assert.match(html, /src="vscode-webview:\/\/abc\/assets\/app\.js"/);
    assert.match(html, /<div id="app"><\/div>/);
  });

  it("classifies host messages, enforces allowlist, and blocks host_ IDs", () => {
    assert.deepEqual(
      classifyWebviewMessage({ jsonrpc: "2.0", method: "host/ready", params: {} }),
      { kind: "host", method: "host/ready", params: {} }
    );
    assert.deepEqual(
      classifyWebviewMessage({ jsonrpc: "2.0", id: "host_99", method: "symbol/getOutline", params: {} }),
      { kind: "reject_reserved_id" }
    );
    assert.deepEqual(
      classifyWebviewMessage({ jsonrpc: "2.0", id: 2, method: "workspace/load", params: {} }),
      { kind: "reject_method", id: 2, method: "workspace/load" }
    );
    const forwarded = classifyWebviewMessage(
      JSON.stringify({ jsonrpc: "2.0", id: "1", method: "symbol/toPhysicalLine", params: { uri: "x", line: 0 } })
    );
    assert.equal(forwarded.kind, "forward");
    assert.equal(forwarded.method, "symbol/toPhysicalLine");
    assert.deepEqual(classifyWebviewMessage("not json"), { kind: "invalid" });
  });

  it("generates stable snapshot keys, theme classes, and preferred project selection", () => {
    assert.equal(
      getSnapshotStorageKey("C:\\Dev\\Plc\\"),
      "tcVisualizer.snapshot.c:\\dev\\plc"
    );
    assert.equal(resolveThemeClass(true), "theme-light");
    assert.equal(resolveThemeClass(false), "theme-dark");

    assert.equal(
      pickPreferredProjectInFolder("C:\\Proj", ["notes.txt", "b.plcproj", "a.tpproj"]),
      path.join("C:\\Proj", "a.tpproj")
    );
    assert.equal(
      pickPreferredProjectInFolder("C:\\Proj", ["app.tsproj", "app.sln", "plc.plcproj"]),
      path.join("C:\\Proj", "app.sln")
    );
    assert.equal(
      pickPreferredProjectInFolder("C:\\Proj", ["Main.TcPOU"]),
      "C:\\Proj"
    );
  });
});

describe("ActivityBarLauncher", () => {
  it("opens visualizer on visible, ignores hidden events, coalesces duplicate initial visible triggers, and allows subsequent clicks after cooldown", async () => {
    let nowMs = 0;
    let releaseFirstOpen;
    let openCount = 0;

    const launcher = new ActivityBarLauncher({
      now: () => nowMs,
      coalesceMs: 250,
      openVisualizer: async () => {
        openCount += 1;
        if (openCount === 1) {
          await new Promise((resolve) => {
            releaseFirstOpen = resolve;
          });
        }
      },
    });

    assert.equal(await launcher.handleVisibilityChange(false), false);
    assert.equal(openCount, 0);

    const first = launcher.handleVisibilityChange(true);
    const concurrent = await launcher.handleVisibilityChange(true);
    assert.equal(concurrent, false);

    releaseFirstOpen();
    assert.equal(await first, true);
    assert.equal(openCount, 1);

    // Within cooldown window -> coalesced.
    nowMs = 100;
    assert.equal(await launcher.handleVisibilityChange(true), false);
    assert.equal(openCount, 1);

    // After cooldown expires -> re-launches cleanly.
    nowMs = 260;
    assert.equal(await launcher.handleVisibilityChange(true), true);
    assert.equal(openCount, 2);
  });

  it("recovers launch state cleanly if openVisualizer rejects", async () => {
    let nowMs = 0;
    let attempts = 0;
    const launcher = new ActivityBarLauncher({
      now: () => nowMs,
      coalesceMs: 250,
      openVisualizer: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("open failed");
        }
      },
    });

    await assert.rejects(() => launcher.handleVisibilityChange(true), /open failed/);
    nowMs = 300;
    assert.equal(await launcher.handleVisibilityChange(true), true);
    assert.equal(attempts, 2);
  });
});

describe("activity bar manifest and assets", () => {
  it("contributes lazy Activity Bar view container, welcome links, .vscodeignore rule, and monochrome SVG icon", () => {
    const extRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(extRoot, "..", "..");
    const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, "package.json"), "utf8"));

    assert.ok(pkg.activationEvents.includes("onView:twincatVisualizer.launcher"));
    assert.equal(pkg.activationEvents.includes("*"), false);
    assert.equal(pkg.activationEvents.includes("onStartupFinished"), false);

    const container = pkg.contributes?.viewsContainers?.activitybar?.[0];
    assert.equal(container?.id, "twincatVisualizer");
    assert.equal(container?.icon, "resources/activity-icon.svg");

    const view = pkg.contributes?.views?.twincatVisualizer?.[0];
    assert.equal(view?.id, "twincatVisualizer.launcher");
    assert.equal(view?.when, undefined);

    const welcome = pkg.contributes?.viewsWelcome?.[0];
    assert.equal(welcome?.view, "twincatVisualizer.launcher");
    assert.match(welcome?.contents ?? "", /command:twincatVisualizer\.open/);
    assert.match(welcome?.contents ?? "", /command:twincatVisualizer\.visualizeActive/);

    const vsIgnore = fs.readFileSync(path.join(extRoot, ".vscodeignore"), "utf8");
    assert.match(vsIgnore, /^!resources\/activity-icon\.svg$/m);

    const svg = fs.readFileSync(path.join(repoRoot, "assets", "activity-icon.svg"), "utf8");
    assert.match(svg, /<svg\b/);
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.match(svg, /currentColor/);
    assert.doesNotMatch(svg, /<rect[^>]*width="24"[^>]*height="24"[^>]*fill="(?!none)[^"]+"/i);
  });
});

describe("bundled JetBrains Mono font assets", () => {
  it("bundles valid offline JetBrains Mono WOFF2 fonts, configures --font-code, and stages them in prepare-assets", () => {
    const extRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(extRoot, "..", "..");
    const fontFiles = [
      "JetBrainsMono-Regular.woff2",
      "JetBrainsMono-Medium.woff2",
      "JetBrainsMono-Italic.woff2",
    ];

    for (const fileName of fontFiles) {
      const fontPath = path.join(repoRoot, "web-ui", "src", "assets", "fonts", fileName);
      assert.ok(fs.existsSync(fontPath), `Missing font asset: ${fileName}`);
      const buf = fs.readFileSync(fontPath);
      assert.ok(buf.length > 0, `Empty font asset: ${fileName}`);
      assert.equal(buf.subarray(0, 4).toString("ascii"), "wOF2", `Invalid WOFF2 magic: ${fileName}`);
    }

    const css = fs.readFileSync(path.join(repoRoot, "web-ui", "src", "styles.css"), "utf8");
    assert.match(css, /font-family:\s*"JetBrains Mono";[\s\S]*?font-weight:\s*400;/);
    assert.match(css, /font-family:\s*"JetBrains Mono";[\s\S]*?font-weight:\s*500;/);
    assert.match(css, /font-family:\s*"JetBrains Mono";[\s\S]*?font-style:\s*italic;/);
    assert.match(css, /--font-code:\s*"JetBrains Mono",/);

    const prepareScript = fs.readFileSync(path.join(extRoot, "scripts", "prepare-assets.mjs"), "utf8");
    for (const fileName of fontFiles) {
      assert.ok(prepareScript.includes(fileName), `prepare-assets.mjs missing ${fileName}`);
    }
  });
});

describe("real tc-visualizer-core sidecar smoke test", () => {
  const exeName = process.platform === "win32" ? "tc-visualizer-core.exe" : "tc-visualizer-core";
  const binaryPath = path.resolve(__dirname, "..", "..", "..", "core-rust", "target", "release", exeName);

  it(
    "loads a minimal TwinCAT project, resolves symbol/toPhysicalLine, and unloads cleanly",
    { skip: !fs.existsSync(binaryPath) ? "Release binary not built" : false },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-vis-vscode-"));
      const plcprojPath = path.join(tmpDir, "Sample.plcproj");
      const mainPath = path.join(tmpDir, "MAIN.TcPOU");

      fs.writeFileSync(
        plcprojPath,
        `<Project><ItemGroup><Compile Include="MAIN.TcPOU" /></ItemGroup></Project>`,
        "utf8"
      );
      fs.writeFileSync(
        mainPath,
        `<?xml version="1.0" encoding="utf-8"?>
<TcPlcObject Version="1.1.0.1">
  <POU Name="MAIN" Id="{11111111-1111-1111-1111-111111111111}" SpecialFunc="None">
    <Declaration><![CDATA[PROGRAM MAIN
VAR
  nCounter : INT;
END_VAR]]></Declaration>
    <Implementation>
      <ST><![CDATA[nCounter := nCounter + 1;]]></ST>
    </Implementation>
  </POU>
</TcPlcObject>`,
        "utf8"
      );

      const client = new SidecarClient(binaryPath);
      client.start();

      try {
        const summary = await client.call("workspace/load", { path: plcprojPath }, 15_000);
        assert.equal(summary.rootCount, 1);
        assert.ok(Array.isArray(summary.objects));
        assert.ok(summary.objects.some((o) => o.name === "MAIN"));

        const outline = await client.call("symbol/getOutline", { uriOrName: "MAIN" });
        assert.equal(outline.CLASS_TYPE, "Symbol");
        assert.match(outline.uri, /MAIN\.TcPOU$/i);

        const phys = await client.call("symbol/toPhysicalLine", { uri: outline.uri, line: 0 });
        assert.match(phys.filePath, /MAIN\.TcPOU$/i);
        assert.ok(phys.physicalLine >= 1);
      } finally {
        await client.unloadAndDispose();
        assert.equal(client.isRunning, false);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
});
