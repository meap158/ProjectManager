param([string]$DataDir = $env:DATA_DIR)

$ErrorActionPreference = 'Stop'
if (-not $DataDir) { $DataDir = 'data' }
if (-not [IO.Path]::IsPathRooted($DataDir)) { $DataDir = Join-Path $PSScriptRoot $DataDir }

$instance = Get-Content -LiteralPath (Join-Path $DataDir 'server.json') -Raw | ConvertFrom-Json
$server = [uri]$instance.url
if ($server.Scheme -ne 'http' -or $server.Host -notin @('localhost', '127.0.0.1', '[::1]')) {
    throw 'ProjectManager must be running on loopback.'
}
$endpoint = [UriBuilder]::new($server)
if ($server.Host -eq 'localhost') { $endpoint.Host = '127.0.0.1' }
$endpoint.Path = '/api/agents/codex-accounts'
$null = Invoke-RestMethod -Uri $endpoint.Uri -MaximumRedirection 0

$codex = Get-Command codex -CommandType Application, ExternalScript | Select-Object -First 1
$previousHome = $env:CODEX_HOME
$loginHome = Join-Path ([IO.Path]::GetTempPath()) ('ProjectManager-Codex-' + [guid]::NewGuid())
$authFile = Join-Path $loginHome 'auth.json'
try {
    $env:CODEX_HOME = $loginHome
    & $codex.Source -c 'cli_auth_credentials_store=file' login
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $authFile -PathType Leaf)) {
        throw 'Codex sign-in did not complete.'
    }
} finally {
    $env:CODEX_HOME = $previousHome
}

try {
    $body = @{ authJson = Get-Content -LiteralPath $authFile -Raw } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod -Uri $endpoint.Uri -Method Post -ContentType 'application/json' `
        -Body $body -MaximumRedirection 0
} catch {
    throw "ProjectManager could not save the login. Use Import auth.json with this file: $authFile"
}
Remove-Item -LiteralPath $authFile
Write-Host 'Codex login saved in ProjectManager.'
