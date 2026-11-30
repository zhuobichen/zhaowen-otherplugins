# install.ps1 — Install / refresh the Zotero wallpaper theme (Windows)
#
#   .\install.ps1                       # auto-detect the Zotero profile
#   .\install.ps1 -ProfileDir "<path>"  # specify the profile directory
#
# What it does:
#   1. Refuses to run while Zotero is open (Zotero rewrites prefs.js on exit)
#   2. Copies userChrome.css + wallpaper.jpg into <profile>/chrome/
#   3. Ensures toolkit.legacyUserProfileCustomizations.stylesheets = true
#   4. Tells you to restart Zotero
#
# To uninstall: delete the two files and set the pref back to false.

param([string]$ProfileDir)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# --- 1. Zotero must be closed -------------------------------------------
if (Get-Process zotero -ErrorAction SilentlyContinue) {
    Write-Host "Zotero is running. Close it completely first (prefs.js gets overwritten on exit)." -ForegroundColor Yellow
    exit 1
}

# --- 2. Locate the profile ----------------------------------------------
if (-not $ProfileDir) {
    $base = Join-Path $env:APPDATA "Zotero\Zotero\Profiles"
    if (-not (Test-Path $base)) {
        Write-Host "Cannot find Zotero profiles at $base — pass -ProfileDir explicitly." -ForegroundColor Red
        exit 1
    }
    $dirs = @(Get-ChildItem $base -Directory | Sort-Object LastWriteTime -Descending)
    if ($dirs.Count -eq 0) {
        Write-Host "No profile directory found under $base" -ForegroundColor Red
        exit 1
    }
    $ProfileDir = $dirs[0].FullName
    if ($dirs.Count -gt 1) {
        Write-Host "Multiple profiles found; using the most recently modified one:" -ForegroundColor Yellow
        Write-Host "  $ProfileDir"
        Write-Host "  (use -ProfileDir to pick another)"
    }
}
if (-not (Test-Path $ProfileDir -PathType Container)) {
    Write-Host "Profile directory does not exist: $ProfileDir" -ForegroundColor Red
    exit 1
}

# --- 3. Copy the theme files --------------------------------------------
$chrome = Join-Path $ProfileDir "chrome"
New-Item -ItemType Directory -Force -Path $chrome | Out-Null
foreach ($f in @("userChrome.css", "wallpaper.jpg")) {
    $src = Join-Path $here $f
    if (-not (Test-Path $src)) {
        Write-Host "Missing $src — keep install.ps1 next to the theme files." -ForegroundColor Red
        exit 1
    }
    Copy-Item -LiteralPath $src -Destination (Join-Path $chrome $f) -Force
    Write-Host "copied  $f  ->  $chrome"
}

# --- 4. Enable userChrome.css -------------------------------------------
$prefs = Join-Path $ProfileDir "prefs.js"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$prefLine = 'user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);'

if (-not (Test-Path $prefs)) {
    [System.IO.File]::WriteAllText($prefs, "$prefLine`n", $utf8NoBom)
    Write-Host "created prefs.js with the stylesheet pref"
} else {
    $content = [System.IO.File]::ReadAllText($prefs)
    if ($content -match 'toolkit\.legacyUserProfileCustomizations\.stylesheets') {
        # flip false -> true if needed; leave it alone if already true
        $new = [regex]::Replace(
            $content,
            '(user_pref\("toolkit\.legacyUserProfileCustomizations\.stylesheets"\s*,\s*)false',
            '${1}true'
        )
        if ($new -ne $content) {
            [System.IO.File]::WriteAllText($prefs, $new, $utf8NoBom)
            Write-Host "pref was false -> set to true"
        } else {
            Write-Host "pref already enabled"
        }
    } else {
        [System.IO.File]::AppendAllText($prefs, "`n$prefLine`n", $utf8NoBom)
        Write-Host "appended the stylesheet pref"
    }
}

Write-Host ""
Write-Host "Done. Start Zotero and the wallpaper should appear." -ForegroundColor Green
Write-Host "To change the wallpaper: replace <profile>/chrome/wallpaper.jpg and restart Zotero."
