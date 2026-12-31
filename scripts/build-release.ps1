Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$UiDir = Join-Path $RepoRoot "ui"
$ReleaseDir = Join-Path $RepoRoot "dist\oka-release"
$DeployDir = Join-Path $RepoRoot "deploy"

function Assert-LastExit {
    param([string]$Step)
    if ($LASTEXITCODE -ne 0) {
        throw "Step failed ($Step) with exit code $LASTEXITCODE"
    }
}

function Resolve-NodeExe {
    $cmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
    if ($cmd) { return $cmd }
    $defaultPath = "C:\Program Files\nodejs\node.exe"
    if (Test-Path $defaultPath) { return $defaultPath }
    throw "Node.js executable not found in PATH or $defaultPath"
}

Write-Host "=== Building oka release package into $ReleaseDir ===" -ForegroundColor Cyan

New-Item -ItemType Directory -Force -Path $ReleaseDir | Out-Null

$WebOut = Join-Path $ReleaseDir "web"
$WinOut = Join-Path $ReleaseDir "windows"
if (Test-Path $WebOut) { Remove-Item -Recurse -Force $WebOut }
if (Test-Path $WinOut) { Remove-Item -Recurse -Force $WinOut }

Push-Location $UiDir
try {
    Write-Host "[1/6] Running nsh check..."
    nsh check
    Assert-LastExit "nsh check"

    Write-Host "[2/6] Packaging Web UI bundle..."
    nsh package --target web -o ../dist/oka-release/web --icon assets/avatar.png
    Assert-LastExit "nsh package --target web"

    Write-Host "[3/6] Packaging Windows desktop UI..."
    nsh package --target windows -o ../dist/oka-release/windows --icon assets/avatar.png
    Assert-LastExit "nsh package --target windows"
}
finally {
    Pop-Location
}

Push-Location $RepoRoot
try {
    $nodeExe = Resolve-NodeExe
    $webIndex = Join-Path $ReleaseDir "web\oka\index.html"
    if (-not (Test-Path $webIndex)) {
        throw "Expected packaged Web index.html at $webIndex"
    }

    Write-Host "[4/6] Localizing release Web index.html (zh-CN + .br/.gz)..."
    & $nodeExe (Join-Path $RepoRoot "scripts\localize-web.mjs") $webIndex
    Assert-LastExit "localize-web.mjs"

    Write-Host "[5/6] Building cargo release binary (oka-server)..."
    $cargoLines = cargo build --release -p oka-server --bin oka-server --message-format=json-render-diagnostics
    Assert-LastExit "cargo build --release -p oka-server --bin oka-server"

    $ServerBin = $null
    foreach ($line in $cargoLines) {
        if (-not $line -or -not $line.TrimStart().StartsWith("{")) { continue }
        $msg = $line | ConvertFrom-Json
        if ($msg.reason -eq "compiler-artifact" -and $msg.target.name -eq "oka-server" -and ($msg.target.kind -contains "bin") -and $msg.executable) {
            $ServerBin = $msg.executable
        }
    }
    if (-not $ServerBin) {
        $fallbackBin = Join-Path $RepoRoot "target\release\oka-server.exe"
        if (Test-Path $fallbackBin) {
            $ServerBin = $fallbackBin
        }
    }
    if (-not $ServerBin -or -not (Test-Path $ServerBin)) {
        throw "Expected release binary oka-server.exe was not found (resolved: $ServerBin)"
    }
    Write-Host "Copying release binary from $ServerBin"
    Copy-Item -Force $ServerBin (Join-Path $ReleaseDir "oka-server.exe")

    Write-Host "[6/6] Copying redacted config templates and startup guide..."
    foreach ($file in @("config.example.toml", "cloud-config.example.toml", "启动说明.txt")) {
        $src = Join-Path $DeployDir $file
        if (-not (Test-Path $src)) {
            throw "Missing release template file: $src"
        }
        Copy-Item -Force $src (Join-Path $ReleaseDir $file)
    }
}
finally {
    Pop-Location
}

Write-Host "=== Release package ready at $ReleaseDir ===" -ForegroundColor Green
