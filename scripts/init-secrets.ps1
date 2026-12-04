#Requires -Version 5.1
<#
.SYNOPSIS
    Prepares a checkout to run docker-compose.prod.yml. Run once before the first start.

.DESCRIPTION
    1. Creates .env.prod with random passwords if it does not exist yet.
       (Adds any missing keys to an existing .env.prod; never changes existing values.)
    2. Writes each credential to secrets/<name>.txt (Docker secrets).
    3. Creates prod/keycloak/stigman-realm.json from stigman-realm.json.example,
       with the web UI "admin" user's password set to APP_USER_PW and the Grafana
       sign-on client secret set to GRAFANA_OAUTH_SECRET. An existing realm file
       without the Grafana client gets it added.
    4. Creates a self-signed TLS certificate for https://localhost in prod/certs/
       if none exists.

    None of these files are committed: they are all listed in .gitignore.

.EXAMPLE
    .\scripts\init-secrets.ps1
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EnvFile     = Join-Path $ProjectRoot '.env.prod'
$SecretsDir  = Join-Path $ProjectRoot 'secrets'
$RealmDir    = Join-Path $ProjectRoot 'prod/keycloak'
$CertDir     = Join-Path $ProjectRoot 'prod/certs'

function New-RandomPassword([int]$Length = 28) {
    # Letters and digits only: safe in .env files, shell scripts and SQL.
    $chars = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
    $rng   = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = New-Object byte[] ($Length * 2)
    $rng.GetBytes($bytes)
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $bytes) {
        if ($sb.Length -ge $Length) { break }
        # Reject values that would bias the distribution.
        if ($b -lt (256 - (256 % $chars.Length))) { [void]$sb.Append($chars[$b % $chars.Length]) }
    }
    return $sb.ToString()
}

function Set-OwnerOnly([string]$Path) {
    if (-not $IsWindowsPlatform) { & chmod 600 $Path; return }
    # Remove inherited permissions and grant only the current user.
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $Path /inheritance:r /grant:r "${identity}:F" | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not restrict permissions on $Path" }
}

function Invoke-Native([scriptblock]$Command) {
    # Native tools write progress to stderr; in Windows PowerShell that is not an error.
    $saved = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Command 2>&1 | Out-Null } finally { $ErrorActionPreference = $saved }
}

$IsWindowsPlatform = ($PSVersionTable.PSVersion.Major -lt 6) -or $IsWindows

# ---- 1. .env.prod -------------------------------------------------------------
# Keys that hold passwords; any that are missing get a random value.
$PasswordKeys = 'KC_ADMIN_PW', 'APP_USER_PW', 'MYSQL_ROOT_PW', 'MYSQL_PW', 'KC_DB_PW', 'MYSQL_EXPORTER_PW', 'GRAFANA_ADMIN_PW', 'GRAFANA_OAUTH_SECRET'

$EnvVars = [ordered]@{}
if (Test-Path $EnvFile) {
    foreach ($line in (Get-Content $EnvFile)) {
        if ($line -match '^\s*$' -or $line -match '^\s*#') { continue }
        if ($line -match '^([^=]+)=(.*)$') { $EnvVars[$Matches[1].Trim()] = $Matches[2].Trim() }
    }
} else {
    Set-Content -Path $EnvFile -Encoding ascii -Value @(
        "# Secrets for docker-compose.prod.yml (generated $(Get-Date -Format yyyy-MM-dd) by scripts/init-secrets.ps1).",
        '# Keep this file out of version control.'
    )
    Write-Host "Created $EnvFile"
}

# Older setups have these two secret files without .env.prod entries: reuse their values.
$ExistingSecretFiles = @{ 'MYSQL_EXPORTER_PW' = 'mysql_exporter_pw.txt'; 'GRAFANA_ADMIN_PW' = 'grafana_admin_pw.txt' }

$added = @()
foreach ($key in $PasswordKeys) {
    if (-not $EnvVars.Contains($key) -or -not $EnvVars[$key]) {
        $existing = $null
        if ($ExistingSecretFiles.ContainsKey($key)) {
            $f = Join-Path $SecretsDir $ExistingSecretFiles[$key]
            if (Test-Path $f -PathType Leaf) { $existing = ([System.IO.File]::ReadAllText($f)).Trim() }
        }
        $EnvVars[$key] = if ($existing) { $existing } else { New-RandomPassword }
        $added += $key
    }
}
if (-not $EnvVars.Contains('CLASSIFICATION')) {
    $EnvVars['CLASSIFICATION'] = 'UNCLASSIFIED'
    $added += 'CLASSIFICATION'
}
if ($added.Count) {
    Add-Content -Path $EnvFile -Encoding ascii -Value ($added | ForEach-Object { "$_=$($EnvVars[$_])" })
    Write-Host "  Added to .env.prod: $($added -join ', ')"
}
Set-OwnerOnly $EnvFile

# ---- 2. secrets/*.txt -----------------------------------------------------------
if (-not (Test-Path $SecretsDir)) { New-Item -ItemType Directory -Path $SecretsDir | Out-Null }

$SecretMap = [ordered]@{
    'MYSQL_PW'          = 'mysql_pw.txt'
    'MYSQL_ROOT_PW'     = 'mysql_root_pw.txt'
    'KC_ADMIN_PW'       = 'kc_admin_pw.txt'
    'KC_DB_PW'          = 'kc_db_pw.txt'
    'MYSQL_EXPORTER_PW' = 'mysql_exporter_pw.txt'
    'GRAFANA_ADMIN_PW'  = 'grafana_admin_pw.txt'
    'GRAFANA_OAUTH_SECRET' = 'grafana_oauth_secret.txt'
}

foreach ($envKey in $SecretMap.Keys) {
    $destFile = Join-Path $SecretsDir $SecretMap[$envKey]
    # Docker creates a directory when a bind-mounted file is missing: clean that up.
    if ((Test-Path $destFile) -and ((Get-Item $destFile) -is [System.IO.DirectoryInfo])) {
        Remove-Item $destFile -Recurse -Force
        Write-Warning "Removed accidental directory at: $destFile"
    }
    # No trailing newline: Docker passes the raw bytes.
    [System.IO.File]::WriteAllText($destFile, $EnvVars[$envKey])
    Set-OwnerOnly $destFile
    Write-Host "  Wrote: secrets/$($SecretMap[$envKey])"
}

# ---- 3. Keycloak realm ----------------------------------------------------------
$Realm        = Join-Path $RealmDir 'stigman-realm.json'
$RealmExample = Join-Path $RealmDir 'stigman-realm.json.example'
if (Test-Path $Realm) {
    # Realm files from before Grafana sign-on: add the "grafana" client from the example.
    $realmObj = Get-Content $Realm -Raw | ConvertFrom-Json
    $hasGrafana = @($realmObj.clients | Where-Object { $_.clientId -eq 'grafana' }).Count -gt 0
    if (-not $hasGrafana -and (Test-Path $RealmExample)) {
        $exampleObj = Get-Content $RealmExample -Raw | ConvertFrom-Json
        $client = $exampleObj.clients | Where-Object { $_.clientId -eq 'grafana' } | Select-Object -First 1
        $client.secret = $EnvVars['GRAFANA_OAUTH_SECRET']
        $realmObj.clients = @($realmObj.clients) + $client
        [System.IO.File]::WriteAllText($Realm, ($realmObj | ConvertTo-Json -Depth 100))
        Set-OwnerOnly $Realm
        Write-Host "  Added the Grafana sign-on client to prod/keycloak/stigman-realm.json"
    } else {
        Write-Host "  Kept existing: prod/keycloak/stigman-realm.json"
    }
} elseif (Test-Path $RealmExample) {
    $json = (Get-Content $RealmExample -Raw).Replace('__APP_USER_PW__', $EnvVars['APP_USER_PW']).Replace('__GRAFANA_OAUTH_SECRET__', $EnvVars['GRAFANA_OAUTH_SECRET'])
    [System.IO.File]::WriteAllText($Realm, $json)
    Set-OwnerOnly $Realm
    Write-Host "  Wrote: prod/keycloak/stigman-realm.json (web UI user 'admin', password = APP_USER_PW)"
} else {
    Write-Warning "Missing $RealmExample - Keycloak will start without the stigman realm."
}

# ---- 4. TLS certificate for https://localhost -----------------------------------
$Crt = Join-Path $CertDir 'localhost.crt'
$Key = Join-Path $CertDir 'localhost.key'
if ((Test-Path $Crt) -and (Test-Path $Key)) {
    Write-Host "  Kept existing: prod/certs/localhost.crt + .key"
} else {
    if (-not (Test-Path $CertDir)) { New-Item -ItemType Directory -Path $CertDir | Out-Null }
    $subj = '/CN=localhost'
    $san  = 'subjectAltName=DNS:localhost,IP:127.0.0.1'
    $openssl = Get-Command openssl -ErrorAction SilentlyContinue
    if (-not $openssl) {
        # Git for Windows ships openssl.
        $gitOpenssl = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
        if (Test-Path $gitOpenssl) { $openssl = Get-Command $gitOpenssl }
    }
    if ($openssl) {
        Invoke-Native { & $openssl.Source req -x509 -newkey rsa:2048 -nodes -days 825 -subj $subj -addext $san -keyout $Key -out $Crt }
    } else {
        # Fall back to a throwaway container.
        $mount = (Resolve-Path $CertDir).Path
        Invoke-Native { & docker run --rm -v "${mount}:/certs" alpine:3 sh -c "apk add --no-cache openssl >/dev/null && openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj '$subj' -addext '$san' -keyout /certs/localhost.key -out /certs/localhost.crt" }
    }
    if (-not ((Test-Path $Crt) -and (Test-Path $Key))) { throw 'Could not create the TLS certificate (need openssl or Docker).' }
    Write-Host "  Wrote: prod/certs/localhost.crt + .key (self-signed, browsers will warn)"
}

Write-Host ''
Write-Host 'Done. Next:'
Write-Host '  .\scripts\stigma.ps1 start      (or: docker compose --env-file .env.prod -f docker-compose.prod.yml up --build -d)'
Write-Host '  Open https://localhost and sign in as admin with APP_USER_PW from .env.prod.'
Write-Host '  Keycloak already set up before Grafana sign-on was added? Run .\scripts\enable-grafana-sso.ps1 once.'
