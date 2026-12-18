param(
    [Parameter(Mandatory)][string]$From,
    [Parameter(Mandatory)][string]$To,
    [Parameter(Mandatory)][string]$BaseExe,
    [Parameter(Mandatory)][string]$TargetExe,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$keyFile = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PACSman/release-signing-key.dpapi'
$key = (Get-Content -LiteralPath $keyFile -Raw).Trim() | ConvertTo-SecureString
$handle = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($key)
try {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($handle) |
        node (Join-Path $PSScriptRoot 'make-portable-update.mjs') $From $To $BaseExe $TargetExe $OutputDirectory
    if ($LASTEXITCODE) { throw 'Could not generate the portable update.' }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($handle)
    $key.Dispose()
}
