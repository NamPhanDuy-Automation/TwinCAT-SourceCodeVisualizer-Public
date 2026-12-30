import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(extRoot, "..", "..");

const exeName = process.platform === "win32" ? "tc-visualizer-core.exe" : "tc-visualizer-core";

function ensureFile(filePath, hint) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required asset: ${filePath}${hint ? ` (${hint})` : ""}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Required asset is empty or not a file: ${filePath}`);
  }
  return stat.size;
}

function copyChecked(src, dest, hint) {
  const size = ensureFile(src, hint);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  ensureFile(dest);
  return size;
}

// 1. Rust sidecar binary
const sidecarSrc = path.join(repoRoot, "core-rust", "target", "release", exeName);
const sidecarDest = path.join(extRoot, "bin", exeName);
const sidecarBytes = copyChecked(
  sidecarSrc,
  sidecarDest,
  "Run 'cargo build --release --manifest-path core-rust/Cargo.toml' first."
);

// 2. Shared Web UI bundle (clean media/web-ui first to remove stale files)
const webDistRoot = path.join(repoRoot, "web-ui", "dist");
const mediaWebUiRoot = path.join(extRoot, "media", "web-ui");
fs.rmSync(mediaWebUiRoot, { recursive: true, force: true });

const webFiles = [
  "index.html",
  path.join("assets", "app.js"),
  path.join("assets", "app.css"),
  path.join("assets", "JetBrainsMono-Regular.woff2"),
  path.join("assets", "JetBrainsMono-Medium.woff2"),
  path.join("assets", "JetBrainsMono-Italic.woff2"),
];
let webTotalBytes = 0;
for (const rel of webFiles) {
  webTotalBytes += copyChecked(
    path.join(webDistRoot, rel),
    path.join(mediaWebUiRoot, rel),
    "Run 'npm --prefix web-ui run build' first."
  );
}

// 3. Extension icons, license, and notices
const iconBytes = copyChecked(
  path.join(repoRoot, "assets", "icon.png"),
  path.join(extRoot, "resources", "icon.png")
);
const activityIconBytes = copyChecked(
  path.join(repoRoot, "assets", "activity-icon.svg"),
  path.join(extRoot, "resources", "activity-icon.svg")
);
copyChecked(path.join(repoRoot, "LICENSE"), path.join(extRoot, "LICENSE"));
copyChecked(
  path.join(repoRoot, "THIRD_PARTY_NOTICES.txt"),
  path.join(extRoot, "THIRD_PARTY_NOTICES.txt")
);

// 4. Ensure dist/ folder exists for VSIX output
fs.mkdirSync(path.join(extRoot, "dist"), { recursive: true });

console.log(
  `Prepared VS Code extension assets: sidecar=${(sidecarBytes / 1024 / 1024).toFixed(2)} MB, web-ui=${(webTotalBytes / 1024).toFixed(1)} KB, icon=${(iconBytes / 1024).toFixed(1)} KB, activityIcon=${activityIconBytes} B`
);
