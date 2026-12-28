<#
.SYNOPSIS
    Workbench (栈间) 一键本机构建、部署与快捷方式同步脚本。
    默认仅执行轻量校验（宿主同步检查 + 快速 Node 单测），发版时可通过 -FullTests 跑全量回归。
.EXAMPLE
    .\scripts\release-local.ps1
    .\scripts\release-local.ps1 -FullTests
    .\scripts\release-local.ps1 -SkipTests -SkipBuild
#>
[CmdletBinding()]
param(
    [switch]$FullTests,
    [switch]$SkipTests,
    [switch]$SkipPlaywright,
    [switch]$SkipBuild,
    [switch]$Online,
    [string]$DistDir = "dist\v0.3.1-dock",
    [string]$MsvcSetup = "D:\a-software\msvc\setup_x64.bat"
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

function Invoke-Step {
    param([string]$Title, [scriptblock]$Action)
    Write-Host "`n==> $Title" -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
        throw "步骤失败 ($LASTEXITCODE): $Title"
    }
}

function Invoke-Cargo {
    param([string]$CargoArgs)
    $cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
    if (Test-Path $cargoBin) {
        $env:PATH = "$cargoBin;$env:PATH"
    }
    $offlineFlag = if ($Online) { "" } else { "--offline " }
    $cmd = "cargo $CargoArgs"
    if ($CargoArgs -match "^(test|build|check|clippy)\b") {
        $cmd = "cargo $($CargoArgs -replace '^(test|build|check|clippy)\b', "`$1 $offlineFlag")"
    }
    if (Test-Path $MsvcSetup) {
        cmd.exe /d /c "call `"$MsvcSetup`" && $cmd"
    } else {
        cmd.exe /d /c $cmd
    }
}

function Update-ShortcutInPlace {
    param(
        [string]$LinkPath,
        [string]$TargetPath,
        [string]$WorkingDir
    )
    $parent = Split-Path -Parent $LinkPath
    if (-not (Test-Path $parent)) {
        throw "快捷方式目录不存在: $parent"
    }
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($LinkPath)
    $sc.TargetPath = $TargetPath
    $sc.WorkingDirectory = $WorkingDir
    $sc.IconLocation = "$TargetPath,0"
    $sc.Description = "Workbench · Android BSP 开发工作台"
    $sc.Save()

    $verify = $shell.CreateShortcut($LinkPath)
    return [PSCustomObject]@{
        LinkPath   = $LinkPath
        TargetPath = $verify.TargetPath
        WorkingDir = $verify.WorkingDirectory
    }
}

try {
    if (-not $SkipBuild) {
        Invoke-Step "构建前端资源 (npm run ui)" {
            npm run ui
        }
    }

    if (-not $SkipTests) {
        Invoke-Step "校验 Python 宿主脚本打包同步" {
            python scripts/bundle-host.py --check
        }

        Invoke-Step "运行快速 Node 单元测试" {
            node --test `
                tests/layout.mjs `
                tests/diagnostic.mjs `
                tests/log.mjs `
                tests/git-cache.mjs `
                tests/git-gutter.mjs `
                tests/outline.mjs `
                tests/serial-format.mjs
        }

        if ($FullTests) {
            Invoke-Step "运行 Python 单元测试" {
                python -m unittest discover tests -v
            }

            Invoke-Step "运行 Rust 单元测试" {
                Invoke-Cargo "test --locked --features custom-protocol -- --test-threads=1"
            }

            if (-not $SkipPlaywright) {
                Invoke-Step "运行全量 Playwright UI 回归测试" {
                    $globalRoot = (npm root -g).Trim()
                    if (-not $env:NODE_PATH) { $env:NODE_PATH = $globalRoot }
                    node --test --test-concurrency=4 tests/ui/*.test.cjs
                }
            }
        }
    }

    $releaseExe = Join-Path $repoRoot "target\release\workbench.exe"
    $targetDir = Join-Path $repoRoot $DistDir
    $distExe = Join-Path $targetDir "Workbench.exe"

    if (-not $SkipBuild) {
        Invoke-Step "构建 Rust Release 版本" {
            Invoke-Cargo "build --release --locked --features custom-protocol"
        }

        if (-not (Test-Path $releaseExe)) {
            throw "未找到 Release 构建产物: $releaseExe"
        }

        Invoke-Step "备份旧版并更新本机运行目录 ($DistDir)" {
            New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
            $newHash = (Get-FileHash -Algorithm SHA256 -Path $releaseExe).Hash
            $needCopy = $true
            if (Test-Path $distExe) {
                $oldHash = (Get-FileHash -Algorithm SHA256 -Path $distExe).Hash
                if ($oldHash -eq $newHash) {
                    Write-Host "本机可执行文件已是最新构建 (SHA-256 一致)，跳过备份覆盖。"
                    $needCopy = $false
                } else {
                    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
                    $backupDir = Join-Path $repoRoot ("$DistDir-before-$stamp")
                    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
                    # Move-Item 允许在旧版 Workbench.exe 运行时安全移走文件而不中断当前窗口
                    Move-Item -Path $distExe -Destination (Join-Path $backupDir "Workbench.exe")
                    Write-Host "已将旧版程序备份至: $backupDir\Workbench.exe"
                }
            }
            if ($needCopy) {
                Copy-Item -Path $releaseExe -Destination $distExe -Force
            }

            $docsGuide = Join-Path $repoRoot "docs\guide.md"
            if (Test-Path $docsGuide) {
                Copy-Item -Path $docsGuide -Destination (Join-Path $targetDir "README.md") -Force
            }
            foreach ($lic in @("ui\Font-Licenses.txt", "ui\Material-Icon-Theme-LICENSE.txt")) {
                $srcLic = Join-Path $repoRoot $lic
                if (Test-Path $srcLic) {
                    Copy-Item -Path $srcLic -Destination (Join-Path $targetDir (Split-Path -Leaf $lic)) -Force
                }
            }
        }
    }

    if (-not (Test-Path $distExe)) {
        throw "本机程序不存在: $distExe"
    }

    Invoke-Step "原位更新并校验两个「打开工作台」快捷方式" {
        $rootLink = Join-Path $repoRoot "打开工作台.lnk"
        $taskbarLink = Join-Path $env:APPDATA "Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\打开工作台.lnk"

        $r1 = Update-ShortcutInPlace -LinkPath $rootLink -TargetPath $distExe -WorkingDir $targetDir
        if (-not (Test-Path $taskbarLink)) {
            throw "未找到任务栏固定快捷方式: $taskbarLink"
        }
        $r2 = Update-ShortcutInPlace -LinkPath $taskbarLink -TargetPath $distExe -WorkingDir $targetDir

        $distHash = (Get-FileHash -Algorithm SHA256 -Path $distExe).Hash
        $releaseHash = if (Test-Path $releaseExe) { (Get-FileHash -Algorithm SHA256 -Path $releaseExe).Hash } else { "(未构建)" }

        if ($r1.TargetPath -ne $distExe -or $r2.TargetPath -ne $distExe) {
            throw "快捷方式目标校验失败: root=$($r1.TargetPath), taskbar=$($r2.TargetPath)"
        }
        if ((Test-Path $releaseExe) -and ($distHash -ne $releaseHash)) {
            throw "SHA-256 校验失败: dist=$distHash vs release=$releaseHash"
        }

        # 通知 Windows Shell 刷新快捷方式与任务栏图标缓存
        try {
            Add-Type -Namespace WbShell -Name Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, uint uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);' -ErrorAction SilentlyContinue
            [WbShell.Native]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
        } catch {}

        Write-Host "根目录快捷方式: $($r1.LinkPath) -> $($r1.TargetPath)" -ForegroundColor Green
        Write-Host "任务栏快捷方式: $($r2.LinkPath) -> $($r2.TargetPath)" -ForegroundColor Green
        Write-Host "目标程序 SHA-256: $distHash" -ForegroundColor Green
        Write-Host "Release  SHA-256: $releaseHash" -ForegroundColor Green
    }

    Write-Host "`n全部步骤完成！" -ForegroundColor Green
} finally {
    Pop-Location
}
