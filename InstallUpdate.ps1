# Embedded in the desktop app. The parent waits for our signal before it exits.
$ErrorActionPreference = 'Stop'
$ready = [Threading.EventWaitHandle]::OpenExisting($env:XENO_READY)
$src = [IO.Path]::GetFullPath($env:XENO_SOURCE)
$dst = [IO.Path]::GetFullPath($env:XENO_TARGET)
$work = Join-Path $dst '_selfupdate'
$stage = Join-Path $work 'new'
$backup = Join-Path $work 'previous'
$log = Join-Path $work 'update.log'
$reopen = $false
$env:XENOSUITE_UPDATE_RESULT = 'stopped'
$changed = [Collections.Generic.List[object]]::new()

function Write-UpdateLog([string]$text) {
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format s) $text" -ErrorAction SilentlyContinue
}

function Copy-UpdateFile([string]$from, [string]$to) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to))
    for ($try = 0; ; $try++) {
        try { [IO.File]::Copy($from, $to, $true); return }
        catch [IO.IOException] { if ($try -ge 5) { throw }; Start-Sleep -Milliseconds 500 }
    }
}

try {
    if (($src -ne $stage -and [IO.Path]::GetDirectoryName($src) -ne $stage) -or
        !(Test-Path -LiteralPath (Join-Path $src 'XenoSuite.exe') -PathType Leaf)) { throw 'Invalid staging folder.' }
    foreach ($path in @($work, $stage, $src, $backup)) {
        if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected directory link in updater workspace.'
        }
    }
    $parent = Get-Process -Id ([int]$env:XENO_PARENT)
    [void]$ready.Set()
    if (!$parent.WaitForExit(120000)) { throw 'XenoSuite is still running. No files changed.' }
    $reopen = $true
    # Only touch files in this package. The portable folder may also contain unrelated user files.
    $files = foreach ($file in Get-ChildItem -LiteralPath $src -Recurse -File -Force) {
        $rel = $file.FullName.Substring($src.Length + 1)
        $to = Join-Path $dst $rel
        $old = Join-Path $backup $rel
        if ($rel -match '^_selfupdate(\\|$)') { throw 'Unexpected installer content.' }
        $path = $to
        while ($path -ne $dst) {
            if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Cannot replace linked path $rel."
            }
            $path = [IO.Path]::GetDirectoryName($path)
        }
        [pscustomobject]@{ Source = $file.FullName; Target = $to; Backup = $old; Exists = [IO.File]::Exists($to) }
    }
    if (Test-Path -LiteralPath $backup) {
        if ((Resolve-Path -LiteralPath $backup).ProviderPath -ne (Join-Path $work 'previous')) { throw 'Unexpected backup path.' }
        Remove-Item -LiteralPath $backup -Recurse -Force
    }
    foreach ($f in $files) { if ($f.Exists) { Copy-UpdateFile $f.Target $f.Backup } }
    Write-UpdateLog 'Backup complete. Installing update.'
    foreach ($f in $files) {
        $changed.Add($f)
        Copy-UpdateFile $f.Source $f.Target
    }
    $changed.Clear()
    $env:XENOSUITE_UPDATE_RESULT = 'installed'
    Write-UpdateLog 'Update installed.'
    if ((Resolve-Path -LiteralPath $stage).ProviderPath -eq (Join-Path $work 'new')) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
} catch {
    Write-UpdateLog "Install stopped. $_"
    foreach ($f in $changed) {
        try {
            if ($f.Exists) { Copy-UpdateFile $f.Backup $f.Target }
            elseif ([IO.File]::Exists($f.Target)) { [IO.File]::Delete($f.Target) }
        } catch { $reopen = $false; Write-UpdateLog "Restore failed. $_" }
    }
    if ($changed.Count -and $reopen) {
        $env:XENOSUITE_UPDATE_RESULT = 'restored'
        Write-UpdateLog 'Previous version restored.'
    }
} finally {
    $ready.Dispose()
}
if ($reopen) {
    $env:XENO_SOURCE = $env:XENO_TARGET = $env:XENO_PARENT = $env:XENO_READY = $null
    Start-Process -FilePath (Join-Path $dst 'XenoSuite.exe') -WorkingDirectory $dst -WindowStyle Normal
}
