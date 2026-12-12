# aiXdecision TRAE Hook installer (Windows, PowerShell 5.1+)
# Usage:
#   .\install.ps1 -ServiceUrl http://192.168.x.x:8090/v1/decisions -ApiKey aixd-xxxx
# Installs the hook runtime into the TRAE data dir, merges hooks.json and the
# sandbox write permissions, and writes config.json for the decision endpoint.
param(
    [Parameter(Mandatory = $true)][string]$ServiceUrl,
    [Parameter(Mandatory = $true)][string]$ApiKey
)
$ErrorActionPreference = "Stop"

# 1) Node.js 20+
try { $nodeVersion = node --version } catch { $nodeVersion = $null }
if (-not $nodeVersion) { Write-Error "Node.js 20+ is required but 'node' was not found in PATH."; exit 1 }
Write-Host "[1/5] Node.js $nodeVersion"

# 2) TRAE data dir (CN edition uses .trae-cn, international uses .trae)
if (Test-Path "$env:USERPROFILE\.trae-cn") { $dataDir = "$env:USERPROFILE\.trae-cn" }
elseif (Test-Path "$env:USERPROFILE\.trae") { $dataDir = "$env:USERPROFILE\.trae" }
else { Write-Error "TRAE data dir not found: expected $env:USERPROFILE\.trae-cn or $env:USERPROFILE\.trae"; exit 1 }
Write-Host "[2/5] TRAE data dir: $dataDir"

$pkg = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = Join-Path $dataDir "aixdecision"

# 3) Adapter + runtime + MCP server + config.json
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item -Path (Join-Path $pkg "trae-hook.mjs") -Destination $target -Force
Copy-Item -Path (Join-Path $pkg "runtime") -Destination $target -Recurse -Force
Copy-Item -Path (Join-Path $pkg "mcp") -Destination $target -Recurse -Force
$config = [pscustomobject]@{ url = $ServiceUrl; apiKey = $ApiKey }
$config | ConvertTo-Json | Set-Content -Path (Join-Path $target "config.json") -Encoding UTF8
Write-Host "[3/5] Hook runtime + MCP evidence server installed to $target"

# 4) Merge hooks.json (idempotent: keeps existing entries, only adds ours)
$hooksPath = Join-Path $dataDir "hooks.json"
if (Test-Path $hooksPath) {
    $hooks = Get-Content $hooksPath -Raw | ConvertFrom-Json
} else {
    $hooks = [pscustomobject]@{ version = 1; hooks = [pscustomobject]@{} }
}
if (-not $hooks.version) { $hooks | Add-Member -NotePropertyName version -NotePropertyValue 1 -Force }
$command = 'node "' + (Join-Path $target "trae-hook.mjs") + '"'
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
            foreach ($h in @($group.hooks)) { if ($h.command -like "*trae-hook.mjs*") { $hasOurs = $true } }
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
$hooks | ConvertTo-Json -Depth 12 | Set-Content -Path $hooksPath -Encoding UTF8
Write-Host "[4/5] hooks.json merged: $hooksPath"

# 5) Sandbox write permission (TRAE sandbox blocks hook writes by default)
$permPath = Join-Path $dataDir "permission\global.json"
if (Test-Path $permPath) {
    $perm = Get-Content $permPath -Raw | ConvertFrom-Json
    if ($perm.resourceAuthorization -and $perm.resourceAuthorization.filesystem) {
        $rw = @($perm.resourceAuthorization.filesystem.readWrite)
        foreach ($path in @($target, (Get-Location).Path)) {
            if ($rw -notcontains $path) { $rw += $path }
        }
        $perm.resourceAuthorization.filesystem.readWrite = $rw
        $perm | ConvertTo-Json -Depth 20 | Set-Content -Path $permPath -Encoding UTF8
        Write-Host "[5/5] Sandbox readWrite paths merged into $permPath"
    } else {
        Write-Host "[5/5] NOTE: add '$target' and your project dirs to resourceAuthorization.filesystem.readWrite in Settings -> Permission Approval"
    }
} else {
    Write-Host "[5/5] NOTE: add '$target' and your project dirs to resourceAuthorization.filesystem.readWrite in Settings -> Permission Approval"
}

Write-Host ""
Write-Host "Done. Next steps:"
Write-Host "  1. Register the evidence MCP server in TRAE: Settings > MCP > Add server, paste:"
Write-Host '     {"mcpServers": {"aix-evidence": {"command": "node", "args": ["' + (Join-Path $target "mcp\aix-evidence-server.mjs") + '"]}}}'
Write-Host "  2. If hooks are not picked up automatically, enable them in TRAE: Settings > Hooks."
Write-Host "  3. Projects must be Git worktrees; Node.js runs the hook, no Python needed."
Write-Host "  4. Decision policy is per project: nothing triggers until <project>\.claude\aixdecision\bindings.json binds your tools"
Write-Host "     (see runtime\harness\claude-code\bindings.example.json; add a ""synth"" binding to map built-in Grep/Glob/Shell/Read)"
Write-Host "  - Verify: run any prompt in a TRAE session; receipts land in <project>\.claude\aixdecision\receipts\"
