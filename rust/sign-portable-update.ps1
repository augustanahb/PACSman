param(
    [string]$From,
    [Parameter(Mandatory)][string]$To,
    [string]$BaseExe,
    [Parameter(Mandatory)][string]$TargetExe,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [switch]$Installer,
    [switch]$Companion
)

$ErrorActionPreference = 'Stop'
$keyFile = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PACSman/release-signing-key.dpapi'
$key = (Get-Content -LiteralPath $keyFile -Raw).Trim() | ConvertTo-SecureString
$handle = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($key)
try {
    $generator = Join-Path $PSScriptRoot 'make-portable-update.mjs'
    $mode = if ($Companion) { '--companion' } elseif ($Installer) { '--installer' } else { $From }
    $base = if ($Installer -or $Companion) { '-' } else { $BaseExe }
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($handle) | node $generator $mode $To $base $TargetExe $OutputDirectory
    if ($LASTEXITCODE) { throw 'Could not generate the portable update.' }
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($handle)
    $key.Dispose()
}
