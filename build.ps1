# Build the root Collection Tags plugin. Use ZIP paths on all platforms.
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = $PSScriptRoot
$dist = Join-Path $src "dist"
$manifest = Get-Content (Join-Path $src "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$target = Join-Path $dist "collection-tags-$($manifest.version).xpi"
$stage = Join-Path $dist ([guid]::NewGuid().ToString() + ".tmp")

# Keep the last successful package until all files have been added and verified.
try {
    $files = @("manifest.json", "bootstrap.js")
    $files += Get-ChildItem (Join-Path $src "chrome") -File -Recurse | ForEach-Object {
        $_.FullName.Substring($src.Length + 1)
    }
    $zip = [System.IO.Compression.ZipFile]::Open($stage, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($rel in $files) {
            $entry = $rel.Replace('\', '/')
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $zip, (Join-Path $src $rel), $entry)
        }
    } finally {
        $zip.Dispose()
    }
    $check = [System.IO.Compression.ZipFile]::OpenRead($stage)
    try {
        foreach ($icon in $manifest.icons.PSObject.Properties) {
            if ($null -eq $check.GetEntry($icon.Value)) { throw "Missing archive entry: $($icon.Value)" }
        }
    } finally {
        $check.Dispose()
    }
    Move-Item -LiteralPath $stage -Destination $target -Force
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force }
}
Write-Host "built: $target"
Write-Host ("size : {0:N1} KB" -f ((Get-Item $target).Length / 1KB))
Write-Host "Install: Zotero -> Tools -> Add-ons -> gear icon -> Install Add-on From File"
