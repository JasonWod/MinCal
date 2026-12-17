# MinCal - Windows Build Script (D03)
# 修复要点：
#   * 前置条件缺失立即退出并给出安装提示，不再自动下载执行 rustup
#   * npm/npx 固定在 client 目录执行（package.json 在 client 下）
#   * 每步检查退出码，失败立即终止（不再打印固定的 "Build Complete"）
#   * 版本号动态读取 package.json，构建后校验安装包确实存在再输出路径

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path $PSScriptRoot -Parent
$clientDir = Join-Path $repoRoot "client"

Write-Host "=== MinCal Windows Build ===" -ForegroundColor Cyan

# --- 前置条件检查（缺什么退什么，给明确提示）---
function Require-Command($name, $hint) {
    if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
        Write-Host "[ERROR] 缺少 $name。$hint" -ForegroundColor Red
        exit 1
    }
}
Require-Command "rustc" "请安装 Rust (MSVC toolchain): https://rustup.rs/"
Require-Command "cargo" "请安装 Rust (MSVC toolchain): https://rustup.rs/"
Require-Command "node"  "请安装 Node.js 20+ (LTS): https://nodejs.org/"
Require-Command "npm"   "请安装 Node.js 20+ (LTS): https://nodejs.org/"

# --- 版本动态读取 ---
$pkg = Get-Content (Join-Path $clientDir "package.json") -Raw | ConvertFrom-Json
$version = $pkg.version
Write-Host "Building version $version"

# --- 依赖安装 / 类型检查 / 测试 / 构建，每步失败即停 ---
Push-Location $clientDir
try {
    Write-Host "Installing frontend dependencies..." -ForegroundColor Green
    npm.cmd ci
    if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] npm ci 失败" -ForegroundColor Red; exit $LASTEXITCODE }

    Write-Host "Type-checking..." -ForegroundColor Green
    & .\node_modules\.bin\tsc.cmd --noEmit
    if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] 类型检查失败" -ForegroundColor Red; exit $LASTEXITCODE }

    Write-Host "Running tests..." -ForegroundColor Green
    npm.cmd test
    if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] 测试失败" -ForegroundColor Red; exit $LASTEXITCODE }

    Write-Host "Building Tauri app..." -ForegroundColor Green
    npx tauri build
    if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] Tauri 构建失败" -ForegroundColor Red; exit $LASTEXITCODE }
}
finally {
    Pop-Location
}

# --- 校验产物：必须能找到本次生成的安装包 ---
$bundleDir = Join-Path $clientDir "src-tauri\target\release\bundle\nsis"
$installer = Get-ChildItem $bundleDir -Filter "*.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) {
    Write-Host "[ERROR] 构建结束但未找到安装包，请检查 Tauri 输出" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "=== Build Complete! ===" -ForegroundColor Green
Write-Host "Installer: $($installer.FullName)"
Write-Host "Copy this .exe to your colleagues' Windows machines."