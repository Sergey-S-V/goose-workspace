$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$previousDebug = $env:CARGO_PROFILE_DEV_DEBUG
Push-Location (Join-Path $projectRoot 'ui/workspace')
try {
    & node ../node_modules/typescript/bin/tsc --noEmit
    if ($LASTEXITCODE -ne 0) { throw 'TypeScript check failed' }
    & node ../node_modules/vite/bin/vite.js build
    if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed' }
    Set-Location $projectRoot
    $env:CARGO_PROFILE_DEV_DEBUG = '0'
    & cargo build -p goose-workspace --bin goose-workspace-portable --features custom-protocol
    if ($LASTEXITCODE -ne 0) { throw 'Rust build failed' }
    $outputDirectory = Join-Path $projectRoot 'dist/Goose Workspace Portable'
    New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
    $destination = Join-Path $outputDirectory 'Goose Workspace.exe'
    if (Test-Path -LiteralPath $destination) {
        Remove-Item -LiteralPath $destination
    }
    Copy-Item -LiteralPath (Join-Path $projectRoot 'target/debug/goose-workspace-portable.exe') -Destination $destination
    Write-Host "Ready: $destination"
} finally {
    $env:CARGO_PROFILE_DEV_DEBUG = $previousDebug
    Pop-Location
}
