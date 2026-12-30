<#
.SYNOPSIS
    End-to-end build and verification script for TwinCAT Source Code Visualizer.
    Compatible with Windows PowerShell 5.1 and PowerShell 7+.
#>
[CmdletBinding()]
param(
    [ValidateSet("Vs2022", "VsCode", "All")]
    [string]$Target = "Vs2022",

    [ValidateSet("Release", "Debug")]
    [string]$Configuration = "Release",

    [switch]$SkipTests
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Invoke-BuildStep {
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][scriptblock]$Command
    )
    Write-Host ""
    Write-Host "==> $Title" -ForegroundColor Cyan
    $global:LASTEXITCODE = 0
    & $Command
    if ($LASTEXITCODE -ne 0) {
        throw "Step failed with exit code ${LASTEXITCODE}: $Title"
    }
}

function Find-MSBuildPath {
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles(x86)})) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $candidates += (Join-Path $env:ProgramFiles "Microsoft Visual Studio\Installer\vswhere.exe")
    }

    foreach ($vswhere in $candidates) {
        if (Test-Path -LiteralPath $vswhere) {
            $found = & $vswhere -latest -requires Microsoft.Component.MSBuild -find "MSBuild\**\Bin\MSBuild.exe" 2>$null |
                Select-Object -First 1
            if (-not [string]::IsNullOrWhiteSpace($found) -and (Test-Path -LiteralPath $found)) {
                return $found
            }
            $foundFallback = & $vswhere -products * -latest -find "MSBuild\**\Bin\MSBuild.exe" 2>$null |
                Select-Object -First 1
            if (-not [string]::IsNullOrWhiteSpace($foundFallback) -and (Test-Path -LiteralPath $foundFallback)) {
                return $foundFallback
            }
        }
    }

    $msbuildCmd = Get-Command msbuild.exe -ErrorAction SilentlyContinue
    if ($null -ne $msbuildCmd) {
        return $msbuildCmd.Source
    }

    throw "MSBuild.exe not found. Install Visual Studio 2022 (17.x) with the Visual Studio extension development workload."
}

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
Push-Location -LiteralPath $RepoRoot
try {
    # 1. Toolchain verification
    if ($null -eq (Get-Command cargo -ErrorAction SilentlyContinue)) {
        $userCargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
        if (Test-Path -LiteralPath (Join-Path $userCargoBin "cargo.exe")) {
            $env:PATH = "$userCargoBin;$env:PATH"
        }
    }
    $cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
    if ($null -eq $cargoCmd) {
        throw "Rust 'cargo' not found in PATH. Install Rust (>= 1.88) via https://rustup.rs/."
    }

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) {
        throw "Node.js 'node' not found in PATH. Install Node.js (>= 22.6.0)."
    }
    $rawNodeVersion = (& node --version).Trim()
    if ($rawNodeVersion -notmatch '^v?(\d+\.\d+\.\d+)') {
        throw "Unable to parse Node.js version string: '$rawNodeVersion'."
    }
    $nodeVersion = [version]$Matches[1]
    $minNodeVersion = [version]"22.6.0"
    if ($nodeVersion -lt $minNodeVersion) {
        throw "Node.js >= 22.6.0 is required (found $rawNodeVersion)."
    }

    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($null -eq $npmCmd) {
        throw "'npm' not found in PATH."
    }

    $buildVs2022 = $Target -in @("Vs2022", "All")
    $buildVsCode = $Target -in @("VsCode", "All")

    $msbuildPath = $null
    if ($buildVs2022) {
        $msbuildPath = Find-MSBuildPath
    }
    $cargoVersion = (& cargo --version).Trim()
    $npmVersion = (& npm --version).Trim()

    Write-Host "Toolchain verified (Target: $Target):" -ForegroundColor Green
    Write-Host "  Cargo   : $cargoVersion"
    Write-Host "  Node.js : $rawNodeVersion"
    Write-Host "  npm     : v$npmVersion"
    if ($null -ne $msbuildPath) {
        Write-Host "  MSBuild : $msbuildPath"
    }

    # 2. Rust Core (tc-visualizer-core.exe)
    if (-not $SkipTests) {
        Invoke-BuildStep "Rust lint (cargo clippy -D warnings)" {
            & cargo clippy --all-targets --manifest-path core-rust/Cargo.toml -- -D warnings
        }
        Invoke-BuildStep "Rust unit & integration tests (cargo test)" {
            & cargo test --manifest-path core-rust/Cargo.toml
        }
    }
    Invoke-BuildStep "Rust release binary (cargo build --release)" {
        & cargo build --release --manifest-path core-rust/Cargo.toml
    }

    # 3. Web UI (TypeScript + Vite)
    $webLockFile = Join-Path $RepoRoot "web-ui\package-lock.json"
    if (Test-Path -LiteralPath $webLockFile) {
        Invoke-BuildStep "Web UI dependencies (npm ci)" {
            & npm --prefix web-ui ci
        }
    }
    else {
        Invoke-BuildStep "Web UI dependencies (npm install)" {
            & npm --prefix web-ui install
        }
    }

    if (-not $SkipTests) {
        Invoke-BuildStep "Web UI unit tests (npm test)" {
            & npm --prefix web-ui test
        }
    }

    Invoke-BuildStep "Web UI production bundle (npm run build)" {
        & npm --prefix web-ui run build
    }

    # 4. Visual Studio 2022 / TcXaeShell 64Bit VSIX
    if ($buildVs2022) {
        Invoke-BuildStep "VSIX NuGet restore (MSBuild /t:Restore)" {
            & $msbuildPath TwinCAT_SourceCodeVisualizer.sln /t:Restore /nologo /v:minimal
        }

        Invoke-BuildStep "VSIX build ($Configuration | Any CPU)" {
            & $msbuildPath TwinCAT_SourceCodeVisualizer.sln "/p:Configuration=$Configuration" '/p:Platform=Any CPU' /m /nologo /v:minimal
        }

        $vsixPath = Join-Path $RepoRoot "hosts\vs2022-vsix\bin\$Configuration\TwinCAT.CodeVisualizer.Vsix.vsix"
        if (-not (Test-Path -LiteralPath $vsixPath)) {
            throw "Build completed, but expected VSIX artifact was not found at: $vsixPath"
        }

        $vsixItem = Get-Item -LiteralPath $vsixPath
        $sizeMb = $vsixItem.Length / 1MB
        Write-Host ""
        Write-Host "VS 2022 VSIX succeeded!" -ForegroundColor Green
        Write-Host ("  VSIX Path : {0}" -f $vsixItem.FullName)
        Write-Host ("  VSIX Size : {0:N2} MB ({1:N0} bytes)" -f $sizeMb, $vsixItem.Length)
    }

    # 5. VS Code Extension VSIX (win32-x64)
    if ($buildVsCode) {
        $vsCodeExtDir = Join-Path $RepoRoot "hosts\vscode-ext"
        $vsCodeLockFile = Join-Path $vsCodeExtDir "package-lock.json"
        if (Test-Path -LiteralPath $vsCodeLockFile) {
            Invoke-BuildStep "VS Code extension dependencies (npm ci)" {
                & npm --prefix hosts/vscode-ext ci
            }
        }
        else {
            Invoke-BuildStep "VS Code extension dependencies (npm install)" {
                & npm --prefix hosts/vscode-ext install
            }
        }

        Invoke-BuildStep "VS Code extension compile (tsc)" {
            & npm --prefix hosts/vscode-ext run compile
        }

        Invoke-BuildStep "VS Code extension stage assets (prepare-assets)" {
            & npm --prefix hosts/vscode-ext run prepare-assets
        }

        if (-not $SkipTests) {
            Invoke-BuildStep "VS Code extension unit & sidecar smoke tests (npm test)" {
                & npm --prefix hosts/vscode-ext test
            }
        }

        $vsCodeOutDir = Join-Path $vsCodeExtDir "dist"
        if (-not (Test-Path -LiteralPath $vsCodeOutDir)) {
            New-Item -ItemType Directory -Path $vsCodeOutDir -Force | Out-Null
        }
        $vsCodeVsixPath = Join-Path $vsCodeOutDir "twincat-source-code-visualizer-win32-x64.vsix"

        Invoke-BuildStep "VS Code extension package (vsce --target win32-x64)" {
            Push-Location -LiteralPath $vsCodeExtDir
            try {
                & npx --yes @vscode/vsce package --target win32-x64 --no-dependencies --out $vsCodeVsixPath
            }
            finally {
                Pop-Location
            }
        }

        if (-not (Test-Path -LiteralPath $vsCodeVsixPath)) {
            throw "Packaging completed, but expected VS Code VSIX artifact was not found at: $vsCodeVsixPath"
        }

        $vsCodeItem = Get-Item -LiteralPath $vsCodeVsixPath
        $vsCodeSizeMb = $vsCodeItem.Length / 1MB
        Write-Host ""
        Write-Host "VS Code VSIX succeeded!" -ForegroundColor Green
        Write-Host ("  VSIX Path : {0}" -f $vsCodeItem.FullName)
        Write-Host ("  VSIX Size : {0:N2} MB ({1:N0} bytes)" -f $vsCodeSizeMb, $vsCodeItem.Length)
    }
}
finally {
    Pop-Location
}
