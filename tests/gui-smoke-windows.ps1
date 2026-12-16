param(
    [Parameter(Mandatory)] [string] $Executable,
    [Parameter(Mandatory)] [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]+$')] [string] $Identifier
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Windows GUI smoke requires a disposable GitHub-hosted runner profile.'
}

# Tauri uses the Windows LocalAppData known folder for the lock. The common
# five-second probe may have left one behind, so require a fresh restore.
$lock = Join-Path $env:LOCALAPPDATA $Identifier 'google-oauth.lock'
if ([IO.File]::Exists($lock)) { [IO.File]::Delete($lock) }
$profileDir = [IO.Directory]::CreateTempSubdirectory('playlist-webview-').FullName
try {
    $start = [Diagnostics.ProcessStartInfo]::new($Executable)
    $start.WorkingDirectory = Split-Path -LiteralPath $Executable
    $start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = $profileDir
    $app = [Diagnostics.Process]::Start($start)
    try {
        for ($second = 0; $second -lt 45; $second++) {
            if ($app.WaitForExit(1000)) {
                throw "Packaged Windows app exited before Google restore (exit $($app.ExitCode))."
            }
            if ([IO.File]::Exists($lock)) {
                Write-Host "Google restore started for $Identifier (google-oauth.lock created)."
                return
            }
        }
        throw "Timed out after 45 seconds waiting for $lock from the packaged Windows app."
    } finally {
        if (-not $app.HasExited) {
            $app.Kill($true)
            if (-not $app.WaitForExit(5000)) {
                throw 'Could not stop the packaged Windows app.'
            }
        }
    }
} finally {
    # WebView2 descendants can take a moment to release the profile.
    for ($attempt = 0; ; $attempt++) {
        try {
            if ([IO.File]::Exists($lock)) { [IO.File]::Delete($lock) }
            Remove-Item -LiteralPath $profileDir -Recurse -Force
            break
        } catch {
            if ($attempt -ge 10) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}
