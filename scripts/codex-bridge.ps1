# Run from the built checkout as the current Windows user. Do not elevate.
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [string]$NodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source,
    [string]$ConfigPath = (Join-Path $env:USERPROFILE '.dsh-mcp-server\config.json')
)
$ErrorActionPreference = 'Stop'
$node = (Resolve-Path -LiteralPath $NodeExe).Path
$entry = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\dist\cli.js')).Path
$config = (Resolve-Path -LiteralPath $ConfigPath).Path
$dir = Join-Path (Split-Path $config) 'codex-bridge'

$addr = (Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json).codex_wake_url
if ($addr -cnotmatch '^ws://127[.]0[.]0[.]1:([1-9][0-9]{0,4})$' -or [int]$Matches[1] -gt 65535) {
    throw 'Set codex_wake_url to ws://127.0.0.1:PORT in the attach config first.'
}
$port = [int]$Matches[1]
$log = Join-Path $dir 'service.log'
$state = Join-Path $dir 'live.json'
$pause = Join-Path $dir 'pause'
function Note([string]$message) {
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $message" -Encoding UTF8
}
function Resolve-CLI {
    $pkg = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if (!$pkg) { throw 'Missing AppX package' }
    $path = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
    if (!(Test-Path -LiteralPath $path)) { throw 'Missing CLI' }
    return $path
}
function Alive($proc) {
    if (!$proc) { return $false }
    $proc.Refresh()
    return !$proc.HasExited
}
function Launch([string]$exe, [string]$params, [string]$tag) {
    foreach ($ext in 'err','out') {
        $file = Join-Path $dir "$tag.$ext"
        if (Test-Path -LiteralPath $file) {
            Move-Item -LiteralPath $file -Destination "$file.prev" -Force
        }
    }
    $p = Start-Process -FilePath $exe -ArgumentList $params -WorkingDirectory $dir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dir "$tag.out") -RedirectStandardError (Join-Path $dir "$tag.err")
    Note "$tag pid=$($p.Id)"
    return $p
}
# CIM exposes whole microseconds; DateTime has ten 100 ns ticks per microsecond.
function Same-CreationTime([datetime]$start, [datetime]$created) {
    $a = $start.ToUniversalTime().Ticks
    $bTicks = $created.ToUniversalTime().Ticks
    return ($a - ($a % 10)) -eq ($bTicks - ($bTicks % 10))
}
function Find-Server {
    # A failed enumeration must never be interpreted as an available port.
    $listeners = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq $port)
    if (!$listeners.Count) { return $null }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
        throw 'Unexpected listener address or count'
    }
    $ownerId = $listeners[0].OwningProcess
    $proc = Get-Process -Id $ownerId
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerId"
    if (!$info -or !(Same-CreationTime $proc.StartTime $info.CreationDate) -or $proc.SessionId -ne $sessionId) {
        throw "Unstable listener or session mismatch: $ownerId"
    }
    if ((Invoke-CimMethod -InputObject $info -MethodName GetOwnerSid).Sid -ne $sid) {
        throw "Listener belongs to another user: $ownerId"
    }
    $cli = Resolve-CLI
    if ($proc.Path -ne $cli -or $info.ExecutablePath -ne $cli) {
        throw "Not the installed Codex CLI: $ownerId"
    }
    $pattern = '^(?:"' + [regex]::Escape($cli) + '"|' + [regex]::Escape($cli) +
        ')\s+app-server\s+--listen\s+"?' + [regex]::Escape($addr) + '"?\s*$'
    if ($info.CommandLine -notmatch $pattern -or !(Alive $proc)) {
        throw "Unexpected Codex arguments or stale PID: $ownerId"
    }
    return $proc
}
function Publish([string]$phase, $server, $watcher) {
    $status = @{supervisor=$PID; phase=$phase; started=(Get-Date -Format o)}
    if ($server) {
        $status.server = $server.Id
        $status.serverStarted = $server.StartTime.ToString('o')
        $status.source = if ($server.Id -eq $launchedId) { 'started' } else { 'reused' }
    }
    if ($watcher) { $status.watcher = $watcher.Id }
    $status | ConvertTo-Json -Compress | Set-Content -LiteralPath $state -Encoding UTF8
}
function Stop-Watch {
    if (Alive $watcher) { $watcher.Kill(); $watcher.WaitForExit() }
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sessionId = (Get-Process -Id $PID).SessionId
$launchedId = $null
if ($CheckOnly) {
    Resolve-CLI; $node; $entry; $addr
    $existing = Find-Server
    if ($existing) { "Verified listener PID $($existing.Id)" }
    return
}
[void][IO.Directory]::CreateDirectory($dir)
$mutex = New-Object Threading.Mutex($false, "Local\DSH-Codex-Watch-$sid-$port")
try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
if (!$held) { $mutex.Dispose(); throw 'Supervisor already running' }
$watcher = $null
$lastError = $null
Remove-Item Env:CODEX_APP_SERVER_WS_URL -ErrorAction SilentlyContinue
try {
    while (!(Test-Path -LiteralPath $pause)) {
        try {
            $server = Find-Server
            if (!$server) {
                Stop-Watch
                Publish 'waiting' $null $null
                $cli = Resolve-CLI
                $child = Launch $cli "app-server --listen $addr" 'server'
                $launchedId = $child.Id
                for ($i=0; $i -lt 25; $i++) {
                    Start-Sleep -Milliseconds 400
                    if (Test-Path -LiteralPath $pause) { break }
                    $server = Find-Server
                    if ($server -or !(Alive $child)) { break }
                }
                if (!$server) { throw 'No verified listener after launch' }
            }
            if (!(Alive $watcher)) {
                $watcher = Launch $node ('"'+$entry+'" watch --config "'+$config+'"') 'watch'
                Publish 'running' $server $watcher
                Note "verified server=$($server.Id) watch=$($watcher.Id)"
            }
            $lastError = $null
        } catch {
            $reason = $_.Exception.Message
            Stop-Watch
            if ($reason -ne $lastError) {
                Publish 'waiting' $null $null
                Note "waiting: $reason"
                $lastError = $reason
            }
        }
        Start-Sleep -Seconds 5
    }
} finally {
    # Desktop clients can share the server even when we launched it.
    try {
        Stop-Watch
        Publish 'stopped' $null $null
        Note 'stopped watch; retained App Server'
    } finally {
        $mutex.ReleaseMutex()
        $mutex.Dispose()
    }
}
