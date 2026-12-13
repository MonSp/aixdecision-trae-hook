# aiXdecision TRAE Hook installer (Windows, PowerShell 5.1+)
# Usage:
#   .\install.ps1 -ServiceUrl http://192.168.x.x:8090/v1/decisions -ApiKey aixd-xxxx
#   .\install.ps1 ... -DataDir "$env:USERPROFILE\.trae" -ProjectDir D:\work\proj1,D:\work\proj2
# Installs the hook runtime into each TRAE data dir, merges hooks.json, and grants
# the sandbox write permissions the hook needs (transcripts, receipts).
param(
    [Parameter(Mandatory = $true)][string]$ServiceUrl,
    [Parameter(Mandatory = $true)][string]$ApiKey,
    [string[]]$DataDir = @(),
    [string[]]$ProjectDir = @(),
    [switch]$SkipSandboxConfig
)
$ErrorActionPreference = "Stop"

# JSON writes must be UTF-8 without BOM: PowerShell 5.1's Set-Content -Encoding UTF8
# prepends a BOM and both Node's JSON.parse and TRAE's strict parsers reject the file.
function Write-Utf8NoBom([string]$Path, [string]$Content) {
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
}
function Write-JsonFile([string]$Path, $Object, [int]$Depth = 20) {
    Write-Utf8NoBom $Path ($Object | ConvertTo-Json -Depth $Depth -Compress)
}
# Get-Content -Raw on PowerShell 5.1 decodes BOM-less UTF-8 as ANSI and corrupts
# non-ASCII paths; read JSON with explicit UTF-8 instead.
function Read-JsonFile([string]$Path) {
    [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
}

# 1) Node.js 20+ — hooks run in TRAE's sandbox where PATH may not carry node,
# so the hook command must reference node by absolute path.
try { $nodeExe = (Get-Command node -ErrorAction Stop).Source; $nodeVersion = & $nodeExe --version }
catch { Write-Error "Node.js 20+ is required but 'node' was not found in PATH."; exit 1 }
Write-Host "[1/6] Node.js $nodeVersion at $nodeExe"

# 2) TRAE data dirs — -DataDir overrides; by default install into every existing
# dir (CN edition ~/.trae-cn and international ~/.trae can coexist; installing into
# the wrong one leaves the hook silently inactive).
# powershell.exe -File passes "a,b" as one string, so normalize comma-joined values.
$DataDir = @($DataDir | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$ProjectDir = @($ProjectDir | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
if (-not $DataDir -or $DataDir.Count -eq 0) {
    $DataDir = @("$env:USERPROFILE\.trae-cn", "$env:USERPROFILE\.trae") | Where-Object { Test-Path $_ }
}
if (-not $DataDir -or $DataDir.Count -eq 0) {
    Write-Error "TRAE data dir not found: expected $env:USERPROFILE\.trae-cn or $env:USERPROFILE\.trae (or pass -DataDir)"; exit 1
}
if (-not $ProjectDir -or $ProjectDir.Count -eq 0) { $ProjectDir = @((Get-Location).Path) }
Write-Host "[2/6] TRAE data dir(s): $($DataDir -join ', ')"

$pkg = Split-Path -Parent $MyInvocation.MyCommand.Path

foreach ($dataDir in $DataDir) {
    $target = Join-Path $dataDir "aixdecision"

    # 3) Adapter + runtime + MCP server + config.json
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Copy-Item -Path (Join-Path $pkg "trae-hook.mjs") -Destination $target -Force
    Copy-Item -Path (Join-Path $pkg "runtime") -Destination $target -Recurse -Force
    Copy-Item -Path (Join-Path $pkg "mcp") -Destination $target -Recurse -Force
    Write-JsonFile (Join-Path $target "config.json") ([pscustomobject]@{ url = $ServiceUrl; apiKey = $ApiKey })
    Write-Host "[3/6] Hook runtime + MCP evidence server installed to $target"

    # 4) Merge hooks.json (idempotent). A quoted path in PowerShell needs the &
    # call operator or the sandbox parser fails with UnexpectedToken; old bare-node
    # entries from earlier installs are upgraded in place.
    $hooksPath = Join-Path $dataDir "hooks.json"
    if (Test-Path $hooksPath) {
        $hooks = Read-JsonFile $hooksPath
    } else {
        $hooks = [pscustomobject]@{ version = 1; hooks = [pscustomobject]@{} }
    }
    if (-not $hooks.version) { $hooks | Add-Member -NotePropertyName version -NotePropertyValue 1 -Force }
    $command = '& "' + $nodeExe + '" "' + (Join-Path $target "trae-hook.mjs") + '"'
    $eventSpecs = @(
        @{ name = "SessionStart"; matcher = $null; timeout = 15 },
        @{ name = "UserPromptSubmit"; matcher = $null; timeout = 15 },
        @{ name = "PreToolUse"; matcher = "mcp.*"; timeout = 75 },
        @{ name = "PreToolUse"; matcher = "Read"; timeout = 75 },
        @{ name = "PreToolUse"; matcher = "Grep"; timeout = 75 },
        @{ name = "PreToolUse"; matcher = "Glob"; timeout = 75 },
        @{ name = "PreToolUse"; matcher = "Shell"; timeout = 75 },
        @{ name = "PreToolUse"; matcher = "RunCommand"; timeout = 75 },
        @{ name = "PostToolUse"; matcher = "mcp.*"; timeout = 75 },
        @{ name = "PostToolUse"; matcher = "Grep"; timeout = 75 },
        @{ name = "PostToolUse"; matcher = "Glob"; timeout = 75 },
        @{ name = "PostToolUse"; matcher = "Shell"; timeout = 75 },
        @{ name = "PostToolUse"; matcher = "RunCommand"; timeout = 75 }
    )
    foreach ($spec in $eventSpecs) {
        $groups = @()
        $existing = $hooks.hooks.PSObject.Properties[$spec.name]
        if ($existing) { $groups = @($existing.Value) }
        $hasOurs = $false
        foreach ($group in $groups) {
            if ($group.matcher -eq $spec.matcher) {
                foreach ($h in @($group.hooks)) {
                    if ($h.command -like "*trae-hook.mjs*") {
                        $hasOurs = $true
                        if ($h.command -ne $command) { $h.command = $command; $h.timeout = $spec.timeout }
                    }
                }
            }
        }
        if (-not $hasOurs) {
            $hookDef = [pscustomobject]@{ type = "command"; command = $command; timeout = $spec.timeout }
            if ($spec.matcher) {
                $group = [pscustomobject]@{ matcher = $spec.matcher; hooks = @($hookDef) }
            } else {
                $group = [pscustomobject]@{ hooks = @($hookDef) }
            }
            $groups += $group
            $hooks.hooks | Add-Member -NotePropertyName $spec.name -NotePropertyValue $groups -Force
        }
    }
    Write-JsonFile $hooksPath $hooks 12
    Write-Host "[4/6] hooks.json merged: $hooksPath"

    # 5) Sandbox write permissions. Two mechanisms exist across TRAE editions and
    # both are granted: resourceAuthorization in permission\global.json (created
    # when missing instead of skipped) and sandbox.json (Settings -> Sessions ->
    # custom sandbox config). The hook writes transcripts and receipts into the
    # install dir and <project>\.claude\aixdecision\.
    $sandboxPaths = @($target) + @($ProjectDir) | Select-Object -Unique

    $permPath = Join-Path $dataDir "permission\global.json"
    New-Item -ItemType Directory -Force -Path (Split-Path $permPath) | Out-Null
    $perm = if (Test-Path $permPath) { Read-JsonFile $permPath } else { [pscustomobject]@{} }    if (-not $perm.PSObject.Properties["resourceAuthorization"]) {
        $perm | Add-Member -NotePropertyName resourceAuthorization -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    if (-not $perm.resourceAuthorization.PSObject.Properties["filesystem"]) {
        $perm.resourceAuthorization | Add-Member -NotePropertyName filesystem -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    if (-not $perm.resourceAuthorization.filesystem.PSObject.Properties["readWrite"]) {
        $perm.resourceAuthorization.filesystem | Add-Member -NotePropertyName readWrite -NotePropertyValue @() -Force
    }
    $rw = @($perm.resourceAuthorization.filesystem.readWrite)
    foreach ($path in $sandboxPaths) { if ($rw -notcontains $path) { $rw += $path } }
    $perm.resourceAuthorization.filesystem.readWrite = @($rw)
    Write-JsonFile $permPath $perm
    Write-Host "[5/6] resourceAuthorization readWrite merged: $permPath"

    if (-not $SkipSandboxConfig) {
        $sandboxPath = Join-Path $dataDir "sandbox.json"
        if (Test-Path $sandboxPath) {
            $sandbox = Read-JsonFile $sandboxPath
            if (-not $sandbox.PSObject.Properties["filesystem"]) {
                $sandbox | Add-Member -NotePropertyName filesystem -NotePropertyValue ([pscustomobject]@{}) -Force
            }
            if (-not $sandbox.filesystem.PSObject.Properties["readWrite"]) {
                $sandbox.filesystem | Add-Member -NotePropertyName readWrite -NotePropertyValue @() -Force
            }
            $srw = @($sandbox.filesystem.readWrite)
            foreach ($path in $sandboxPaths) { if ($srw -notcontains $path) { $srw += $path } }
            $sandbox.filesystem.readWrite = @($srw)
        } else {
            $sandbox = [pscustomobject]@{
                filesystem = [pscustomobject]@{ readWrite = @($sandboxPaths); readOnly = @() }
                network = [pscustomobject]@{ default = "allow"; allow = @(); deny = @() }
            }
        }
        Write-JsonFile $sandboxPath $sandbox
        Write-Host "[6/6] sandbox.json readWrite merged: $sandboxPath"
    } else {
        Write-Host "[6/6] sandbox.json untouched (-SkipSandboxConfig)"
    }
}

# JSON string escaping for the printed MCP snippet: backslashes must be doubled.
$mcpArgsPath = (Join-Path $target "mcp\aix-evidence-server.mjs") -replace '\\', '\\'
$mcpJson = '{"mcpServers": {"aix-evidence": {"command": "' + $nodeExe + '", "args": ["' + $mcpArgsPath + '"]}}}'

Write-Host ""
Write-Host "Done. Next steps:"
Write-Host "  1. Register the evidence MCP server in TRAE: Settings > MCP > Add server, paste:"
Write-Host "     $mcpJson"
Write-Host "  2. Enable hooks in TRAE: Settings > Hooks (global_hooks_enabled is off by default)."
Write-Host "     hooks.json is hot-reloaded; no restart needed after edits."
Write-Host "  3. Projects must be Git worktrees; Node.js runs the hook, no Python needed."
Write-Host "  4. Decision policy is per project: nothing triggers until <project>\.claude\aixdecision\bindings.json binds your tools"
Write-Host "     (see runtime\harness\claude-code\bindings.example.json; add a ""synth"" binding to map built-in Grep/Glob/Shell/Read)"
Write-Host "  5. Add every project you wire to the sandbox readWrite list (-ProjectDir here, or edit"
Write-Host "     sandbox.json / Settings > Permission Approval later) or receipts cannot be written."
Write-Host "  - Verify: run any prompt in a TRAE session; receipts land in <project>\.claude\aixdecision\receipts\"
Write-Host "  - Troubleshoot: hook dispatch log is %APPDATA%\Trae\logs\<ts>\Modular\agent-hooks.log (Trae CN: %APPDATA%\Trae CN\logs\...)"
