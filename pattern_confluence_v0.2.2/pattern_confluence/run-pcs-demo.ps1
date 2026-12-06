param(
    [Parameter(Mandatory)][string]$Python,
    [Parameter(Mandatory)][string]$Settings,
    [string]$LedgerS3Uri,
    [switch]$Check
)
$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'pcs_demo.py'
if ($Check) {
    & $Python $runner --settings $Settings --check
    exit $LASTEXITCODE
}
& $Python $runner --settings $Settings
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($LedgerS3Uri) {
    $snapshot = Join-Path (Split-Path -Parent (Resolve-Path -LiteralPath $Settings).Path) 'pcs-ledger.json'
    if (Test-Path -LiteralPath $snapshot) {
        aws s3 cp $snapshot $LedgerS3Uri --only-show-errors
        exit $LASTEXITCODE
    }
}
