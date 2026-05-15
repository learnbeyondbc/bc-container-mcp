<#
.SYNOPSIS
    One-command setup for bc-container-mcp.

.DESCRIPTION
    Detects and installs missing prerequisites (Node.js, Docker Engine,
    Windows Containers feature, Hyper-V) automatically, builds the MCP
    server, and registers it in all detected AI client configs (GitHub
    Copilot CLI, VS Code, VS Code Insiders, Cursor, Claude Desktop).
    Safe to re-run at any time.

.EXAMPLE
    .\install.ps1
    .\install.ps1 -Force          # Force rebuild even if already built
    .\install.ps1 -Uninstall      # Remove from all MCP configs
#>
param(
    [switch]$Force,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$ServerName  = 'bc-container'
$ScriptDir   = $PSScriptRoot
$DistEntry   = Join-Path $ScriptDir 'dist' 'index.js'
$ConfigDir   = Join-Path $env:USERPROFILE '.copilot'
$ConfigFile  = Join-Path $ConfigDir 'mcp-config.json'
$NeedsReboot = $false

function Write-Step($msg) { Write-Host "  >> $msg" -ForegroundColor Cyan }
function Write-Done($msg) { Write-Host "  OK $msg" -ForegroundColor Green }
function Write-Skip($msg) { Write-Host "  -- $msg (skipped)" -ForegroundColor DarkGray }
function Write-Warn($msg) { Write-Host "  !! $msg" -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "  FAIL $msg" -ForegroundColor Red }

Write-Host ""
Write-Host "  bc-container-mcp" -ForegroundColor White
Write-Host "  Business Central container management for AI agents" -ForegroundColor DarkGray
Write-Host ""

# ── Uninstall path ──────────────────────────────────────────────────────────
if ($Uninstall) {
    $allConfigs = @(
        @{ File = $ConfigFile; Key = 'mcpServers' }
        @{ File = Join-Path $env:APPDATA 'Code\User\mcp.json'; Key = 'servers' }
        @{ File = Join-Path $env:APPDATA 'Code - Insiders\User\mcp.json'; Key = 'servers' }
        @{ File = Join-Path $env:APPDATA 'Cursor\User\mcp.json'; Key = 'mcpServers' }
        @{ File = Join-Path $env:APPDATA 'Claude\claude_desktop_config.json'; Key = 'mcpServers' }
    )
    foreach ($entry in $allConfigs) {
        $file = $entry.File; $key = $entry.Key
        if (-not (Test-Path $file)) { continue }
        try {
            $cfg = Get-Content $file -Raw | ConvertFrom-Json
            if ($cfg.PSObject.Properties[$key] -and $cfg.$key.PSObject.Properties[$ServerName]) {
                $cfg.$key.PSObject.Properties.Remove($ServerName)
                $cfg | ConvertTo-Json -Depth 10 | Set-Content $file -Encoding UTF8
                Write-Done "Removed '$ServerName' from $file"
            } else {
                Write-Skip "'$ServerName' not in $file"
            }
        } catch { Write-Warn "Could not update $file`: $_" }
    }
    Write-Host ""
    return
}

# ── Helper: check if running elevated ──────────────────────────────────────
function Test-Admin {
    $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $p  = [System.Security.Principal.WindowsPrincipal]$id
    return $p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ── Helper: install via winget ──────────────────────────────────────────────
function Install-WithWinget([string]$PackageId, [string]$DisplayName) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Fail "winget is not available. Install $DisplayName manually from the link shown above."
        exit 1
    }
    Write-Step "Installing $DisplayName via winget..."
    winget install --id $PackageId --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "winget install failed for $DisplayName. Please install manually."
        exit 1
    }
    Write-Done "$DisplayName installed"
}

# ── Helper: refresh PATH in current session ─────────────────────────────────
function Update-SessionPath {
    $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
                [System.Environment]::GetEnvironmentVariable('Path', 'User')
}

# ── 1. Node.js ──────────────────────────────────────────────────────────────
Write-Step 'Checking Node.js...'
$nodeOk = $false
try {
    $nodeVersion = & node --version 2>&1
    if ($nodeVersion -match '^v(\d+)\.(\d+)') {
        $major = [int]$Matches[1]
        $minor = [int]$Matches[2]
        if ($major -gt 22 -or ($major -eq 22 -and $minor -ge 5)) {
            Write-Done "Node.js $nodeVersion"
            $nodeOk = $true
        } else {
            Write-Warn "Node.js $nodeVersion found but v22.5+ is required. Installing the latest LTS..."
        }
    }
} catch {
    Write-Warn 'Node.js not found. Installing...'
}

if (-not $nodeOk) {
    Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js LTS'
    Update-SessionPath
    $nodeVersion = & node --version 2>&1
    Write-Done "Node.js $nodeVersion ready"
}

# ── 2. Windows Containers feature ──────────────────────────────────────────
Write-Step 'Checking Windows Containers feature...'
$containerFeatureOk = $false
try {
    $cf = Get-WindowsOptionalFeature -Online -FeatureName 'Containers' -ErrorAction Stop
    if ($cf.State -eq 'Enabled') {
        Write-Done 'Windows Containers feature enabled'
        $containerFeatureOk = $true
    }
} catch {
    # Not elevated or feature query unavailable — fall back to service check
    if (Get-Service vmcompute -ErrorAction SilentlyContinue) { $containerFeatureOk = $true }
}

if (-not $containerFeatureOk) {
    Write-Warn 'Windows Containers feature is not enabled. Enabling now...'
    Write-Host '  This requires elevation. You may see a UAC prompt.' -ForegroundColor DarkGray
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes(
        'Enable-WindowsOptionalFeature -Online -FeatureName Containers -All -NoRestart'))
    $p = Start-Process powershell -Verb RunAs -Wait -PassThru -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded)
    if ($p.ExitCode -eq 0) { Write-Done 'Windows Containers feature enabled'; $NeedsReboot = $true }
    else { Write-Warn 'Could not auto-enable Windows Containers. Enable it manually and re-run.' }
}

# ── 3. Hyper-V ──────────────────────────────────────────────────────────────
Write-Step 'Checking Hyper-V...'
$hypervOk = $false
try {
    $hv = Get-WindowsOptionalFeature -Online -FeatureName 'Microsoft-Hyper-V' -ErrorAction Stop
    if ($hv.State -eq 'Enabled') { Write-Done 'Hyper-V enabled'; $hypervOk = $true }
} catch {
    if (Get-Service vmms -ErrorAction SilentlyContinue) { $hypervOk = $true }
}

if (-not $hypervOk) {
    Write-Warn 'Hyper-V is not enabled. BC containers require Hyper-V isolation. Enabling now...'
    Write-Host '  This requires elevation. You may see a UAC prompt.' -ForegroundColor DarkGray
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes(
        'Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All -NoRestart'))
    $p = Start-Process powershell -Verb RunAs -Wait -PassThru -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded)
    if ($p.ExitCode -eq 0) { Write-Done 'Hyper-V enabled'; $NeedsReboot = $true }
    else { Write-Warn 'Could not auto-enable Hyper-V. Enable it manually and re-run.' }
}

# ── 4. Docker Engine ────────────────────────────────────────────────────────
Write-Step 'Checking Docker Engine...'
$dockerOk = $false
foreach ($candidate in @('docker', (Join-Path $env:ProgramFiles 'docker\docker.exe'))) {
    try {
        $v = & $candidate --version 2>&1
        if ($v -match 'Docker version') { Write-Done "Docker: $v"; $dockerOk = $true; break }
    } catch { }
}

if (-not $dockerOk) {
    Write-Warn 'Docker Engine not found.'
    Write-Host '  Docker Engine runs as a Windows service (no Docker Desktop needed).' -ForegroundColor DarkGray
    $choice = Read-Host '  Install Docker Engine automatically? (Y/N)'
    if ($choice -match '^[Yy]') {
        Write-Step 'Downloading Docker Engine from download.docker.com...'
        $installBlock = @'
$ErrorActionPreference = 'Stop'
try {
    $feature = Get-WindowsOptionalFeature -FeatureName Containers -Online -ErrorAction SilentlyContinue
    if ($feature -and $feature.State -ne 'Enabled') {
        Enable-WindowsOptionalFeature -FeatureName Containers -Online -NoRestart | Out-Null
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $release = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/moby/moby/releases/latest'
    $tag = $release.tag_name -replace '^(docker-)?v',''
    $url = "https://download.docker.com/win/static/stable/x86_64/docker-$tag.zip"
    $zip = Join-Path ([IO.Path]::GetTempPath()) "docker-$tag.zip"

        # Parallel chunked download (torrent-style): 8 streams via HTTP Range
        # Falls back to single stream if server does not support Accept-Ranges.
        $parallelOk = $false
        try {
            $probe = [System.Net.HttpWebRequest]::Create($url)
            $probe.Method = 'HEAD'
            $probe.Timeout = 15000
            $probeResp = $probe.GetResponse()
            $acceptRanges = $probeResp.GetResponseHeader('Accept-Ranges')
            $contentLength = $probeResp.ContentLength
            $probeResp.Close()
            if ($acceptRanges -eq 'bytes' -and $contentLength -gt 41943040) {
                $streamCount = 8
                $chunkSize = [math]::Ceiling($contentLength / $streamCount)
                Write-Host "Downloading Docker Engine $tag ($([ math]::Round($contentLength/1MB,1)) MB) via $streamCount parallel streams..."
                $jobs = @()
                for ($idx = 0; $idx -lt $streamCount; $idx++) {
                    $byteStart = $idx * $chunkSize
                    $byteEnd   = [math]::Min($byteStart + $chunkSize - 1, $contentLength - 1)
                    $partPath  = "$zip.part$idx"
                    $jobs += Start-Job -ScriptBlock {
                        param($dlUrl, $dlStart, $dlEnd, $dlPath)
                        $req = [System.Net.HttpWebRequest]::Create($dlUrl)
                        $req.AddRange($dlStart, $dlEnd)
                        $req.Timeout = 300000
                        $resp = $req.GetResponse()
                        $src  = $resp.GetResponseStream()
                        $dest = [System.IO.FileStream]::new($dlPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
                        $buf  = New-Object byte[] 65536
                        while (($read = $src.Read($buf, 0, $buf.Length)) -gt 0) { $dest.Write($buf, 0, $read) }
                        $dest.Close(); $src.Close(); $resp.Close()
                    } -ArgumentList $url, $byteStart, $byteEnd, $partPath
                }
                Wait-Job -Job $jobs -Timeout 600 | Out-Null
                $badJobs = @($jobs | Where-Object { $_.State -ne 'Completed' })
                if ($badJobs.Count -gt 0) {
                    $jobs | Remove-Job -Force
                    0..($streamCount - 1) | ForEach-Object { $p = "$zip.part$_"; if (Test-Path $p) { Remove-Item $p -Force } }
                    Write-Host 'Parallel download incomplete; falling back to single stream...'
                } else {
                    $jobs | Remove-Job -Force
                    # Merge parts in order
                    $dest = [System.IO.FileStream]::new($zip, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
                    $buf  = New-Object byte[] 65536
                    for ($idx = 0; $idx -lt $streamCount; $idx++) {
                        $partPath = "$zip.part$idx"
                        $src = [System.IO.FileStream]::new($partPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
                        while (($read = $src.Read($buf, 0, $buf.Length)) -gt 0) { $dest.Write($buf, 0, $read) }
                        $src.Close()
                        Remove-Item $partPath -Force
                    }
                    $dest.Close()
                    Write-Host 'Parallel download complete.'
                    $parallelOk = $true
                }
            }
        } catch {
            Write-Host "Parallel probe failed: $_. Falling back to single stream."
        }
        if (-not $parallelOk) {
            Write-Host "Downloading Docker Engine $tag (single stream)..."
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
        }

        $svc = Get-Service docker -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -eq 'Running') { Stop-Service docker -Force; Start-Sleep 2 }
        Expand-Archive $zip -DestinationPath $env:ProgramFiles -Force
        Remove-Item $zip -Force
        $dockerDir = Join-Path $env:ProgramFiles 'docker'
        $mp = [Environment]::GetEnvironmentVariable('Path','Machine')
        if ($mp -notlike "*$dockerDir*") {
            [Environment]::SetEnvironmentVariable('Path',"$mp;$dockerDir",'Machine')
        }
        if (-not (Get-Service docker -ErrorAction SilentlyContinue)) {
            & (Join-Path $dockerDir 'dockerd.exe') --register-service
        }
        New-Item 'C:\ProgramData\Docker' -ItemType Directory -ErrorAction SilentlyContinue | Out-Null
        Start-Service docker
        Write-Host "Docker Engine $tag installed and running."
} catch { Write-Host "ERROR: $($_.Exception.Message)"; exit 1 }
'@
        $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($installBlock))
        $p = Start-Process powershell -Verb RunAs -Wait -PassThru -ArgumentList @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded)
        Update-SessionPath
        if ($p.ExitCode -eq 0) {
            try {
                $v = & docker --version 2>&1
                if ($v -match 'Docker version') { Write-Done "Docker Engine installed: $v" }
                else { Write-Warn 'Docker installed. A restart may be required.'; $NeedsReboot = $true }
            } catch { Write-Warn 'Docker installed. Restart your machine then re-run this installer.'; $NeedsReboot = $true }
        } else {
            Write-Warn 'Docker Engine install may have failed. Check for errors above.'
        }
    } else {
        Write-Warn 'Skipping Docker install. Container tools will not work until Docker Engine is running.'
    }
}

# ── 5. npm install ──────────────────────────────────────────────────────────
$nodeModules = Join-Path $ScriptDir 'node_modules'
if ((Test-Path $nodeModules) -and -not $Force) {
    Write-Skip 'npm packages already installed'
} else {
    Write-Step 'Installing npm packages...'
    Push-Location $ScriptDir
    & npm install --no-fund --no-audit 2>&1 | Out-Null
    Pop-Location
    if ($LASTEXITCODE -ne 0) { Write-Fail 'npm install failed'; exit 1 }
    Write-Done 'npm packages installed'
}

# ── 6. Build ────────────────────────────────────────────────────────────────
if ((Test-Path $DistEntry) -and -not $Force) {
    Write-Skip 'Server already built'
} else {
    Write-Step 'Building server...'
    Push-Location $ScriptDir
    & npx tsc 2>&1 | Out-Null
    Pop-Location
    if ($LASTEXITCODE -ne 0) { Write-Fail 'Build failed. Run "npx tsc" to see errors.'; exit 1 }
    Write-Done 'Server built'
}

# ── Helper: register a server entry in a JSON config file ──────────────────
function Register-McpServer {
    param(
        [string]$File,
        [string]$ContainerKey,
        [object]$Entry
    )
    $dir = Split-Path $File -Parent
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    if (Test-Path $File) {
        try { $cfg = Get-Content $File -Raw | ConvertFrom-Json }
        catch { $cfg = $null }
    }
    if (-not $cfg) {
        $cfg = [PSCustomObject]@{}
    }
    if (-not $cfg.PSObject.Properties[$ContainerKey]) {
        $cfg | Add-Member -NotePropertyName $ContainerKey -NotePropertyValue ([PSCustomObject]@{})
    }
    if ($cfg.$ContainerKey.PSObject.Properties[$ServerName]) {
        $cfg.$ContainerKey.$ServerName = $Entry
        Write-Done "Updated '$ServerName' in $File"
    } else {
        $cfg.$ContainerKey | Add-Member -NotePropertyName $ServerName -NotePropertyValue $Entry
        Write-Done "Registered '$ServerName' in $File"
    }
    $cfg | ConvertTo-Json -Depth 10 | Set-Content $File -Encoding UTF8
}

# Normalize path separators for JSON
$entryPath = $DistEntry.Replace('\', '/')

# ── 7. Register in Copilot CLI config ───────────────────────────────────────
Write-Step 'Registering in GitHub Copilot CLI...'
Register-McpServer -File $ConfigFile -ContainerKey 'mcpServers' -Entry ([PSCustomObject]@{
    tools   = @('*')
    type    = 'stdio'
    command = 'node'
    args    = @($entryPath)
})

# ── 8. Register in VS Code user config ──────────────────────────────────────
Write-Step 'Registering in VS Code...'
$vsCodeMcpFile = Join-Path $env:APPDATA 'Code\User\mcp.json'
Register-McpServer -File $vsCodeMcpFile -ContainerKey 'servers' -Entry ([PSCustomObject]@{
    type    = 'stdio'
    command = 'node'
    args    = @($entryPath)
})

# ── 9. Register in VS Code Insiders (if installed) ──────────────────────────
$vsCodeInsidersMcpFile = Join-Path $env:APPDATA 'Code - Insiders\User\mcp.json'
if (Test-Path (Join-Path $env:APPDATA 'Code - Insiders\User')) {
    Write-Step 'Registering in VS Code Insiders...'
    Register-McpServer -File $vsCodeInsidersMcpFile -ContainerKey 'servers' -Entry ([PSCustomObject]@{
        type    = 'stdio'
        command = 'node'
        args    = @($entryPath)
    })
}

# ── 10. Register in Cursor (if installed) ────────────────────────────────────
$cursorMcpFile = Join-Path $env:APPDATA 'Cursor\User\mcp.json'
if (Test-Path (Join-Path $env:APPDATA 'Cursor\User')) {
    Write-Step 'Registering in Cursor...'
    Register-McpServer -File $cursorMcpFile -ContainerKey 'mcpServers' -Entry ([PSCustomObject]@{
        type    = 'stdio'
        command = 'node'
        args    = @($entryPath)
    })
}

# ── 11. Register in Claude Desktop (if installed) ────────────────────────────
$claudeMcpFile = Join-Path $env:APPDATA 'Claude\claude_desktop_config.json'
if (Test-Path (Join-Path $env:APPDATA 'Claude')) {
    Write-Step 'Registering in Claude Desktop...'
    Register-McpServer -File $claudeMcpFile -ContainerKey 'mcpServers' -Entry ([PSCustomObject]@{
        command = 'node'
        args    = @($entryPath)
    })
}

# ── Summary ──────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "  Setup complete." -ForegroundColor Green
Write-Host ""
Write-Host "  Next steps:" -ForegroundColor White
Write-Host "  1. Restart VS Code or your AI client to load the server." -ForegroundColor DarkGray
Write-Host "  2. Ask your agent: 'use bc-container MCP to check my environment'" -ForegroundColor DarkGray
Write-Host "  3. To create your first container: 'create a BC 28 sandbox container for Australia'" -ForegroundColor DarkGray
if ($NeedsReboot) {
    Write-Host ""
    Write-Host "  !! A system restart is required to complete Windows feature setup." -ForegroundColor Yellow
    Write-Host "     Restart your machine, then re-run this installer to finish MCP registration." -ForegroundColor DarkGray
}
Write-Host ""
