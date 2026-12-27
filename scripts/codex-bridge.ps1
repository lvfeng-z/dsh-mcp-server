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
function Listening {
    return Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
}
if ($CheckOnly) { Resolve-CLI; $node; $entry; $addr; return }
[void][IO.Directory]::CreateDirectory($dir)
$server = $null
$watcher = $null
# The service owns its listener, not the desktop's per-turn process environment.
Remove-Item Env:CODEX_APP_SERVER_WS_URL -ErrorAction SilentlyContinue
try {
  while (!(Test-Path -LiteralPath $pause)) {
    try {
      if (!(Alive $server)) {
        if (Alive $watcher) { $watcher.Kill(); $watcher.WaitForExit() }
        if (Listening) { throw 'Port occupied; refusing to attach' }
        $cli = Resolve-CLI
        $server = Launch $cli "app-server --listen $addr" 'server'
        $ready = $false
        for ($i=0; $i -lt 25; $i++) {
            Start-Sleep -Milliseconds 400
            if (!(Alive $server)) { break }
            $listeners = @(Listening)
            if ($listeners.Count -eq 1 -and $listeners[0].OwningProcess -eq $server.Id -and $listeners[0].LocalAddress -eq '127.0.0.1') {
                $ready = $true
                break
            }
        }
        if (!$ready) { if (Alive $server) {$server.Kill()}; throw 'Server not ready' }
      }
      if (!(Alive $watcher)) {
        if (!(Alive $server)) { throw 'No server' }
        $watcher = Launch $node ('"'+$entry+'" watch "'+$cli+'" --config "'+$config+'"') 'watch'
        @{supervisor=$PID; server=$server.Id; watcher=$watcher.Id; started=(Get-Date -Format o)} | ConvertTo-Json -Compress | Set-Content -LiteralPath $state -Encoding UTF8
      }
    } catch { Note ('retry: ' + $_.Exception.GetType().Name) }
    Start-Sleep -Seconds 5
  }
} finally {
    if (Alive $watcher) { $watcher.Kill() }
    if (Alive $server) { $server.Kill() }
    Note 'stopped'
}
