$ErrorActionPreference = "Stop"
$Project = Split-Path -Path $PSScriptRoot -Parent
$Archive = Join-Path $Project "pavua.vsix"
$TestParent = [System.IO.Path]::GetFullPath((Join-Path $Project ".test"))
$Scratch = Join-Path $TestParent ("package-" + [guid]::NewGuid().ToString("N"))
Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Path $Scratch -Force | Out-Null
try {
    [System.IO.Compression.ZipFile]::ExtractToDirectory($Archive, $Scratch)
    $Folder = Join-Path $Scratch "extension"
    foreach ($Item in "dist/extension.js", "dist/cli.js", "dist/worker.js", "dist/diskWorker.js", "dist/vaultWorker.js", "dist/shareWorker.js", "media/pavua.svg", "media/pavua.png", "dist/historyWorker.js", "dist/browser.css", "dist/browser.html", "dist/view.js", "dist/codicon.ttf", "dist/codicon.css") {
        $Expected = Get-FileHash -LiteralPath (Join-Path $Project $Item)
        $Actual = Get-FileHash -LiteralPath (Join-Path $Folder $Item)
        if ($Actual.Hash -ne $Expected.Hash) { throw "VSIX differs from the local build for $Item" }
    }
    # Exercise the files from the archive in a clean extension host. This does not install the VSIX.
    & node (Join-Path $PSScriptRoot "integration.mjs") $Folder
    if ($LASTEXITCODE -ne 0) { throw "Extension host failed" }
} finally {
    $Target = (Resolve-Path -LiteralPath $Scratch).Path
    if ((Split-Path -Parent $Target) -eq $TestParent -and (Split-Path -Leaf $Target) -match '^package-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $Target -Recurse -Force
    }
}
