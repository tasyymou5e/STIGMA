#Requires -Version 5.1
<#
.SYNOPSIS
    Adds the "grafana" sign-on client to a running Keycloak (stigman realm).

.DESCRIPTION
    Keycloak imports prod/keycloak/stigman-realm.json only when the realm does not
    exist yet. Installs set up before Grafana sign-on was added therefore lack the
    "grafana" client. This script creates it (or resets its secret) with the value
    in secrets/grafana_oauth_secret.txt, then restarts Grafana.

    Run scripts/init-secrets.ps1 first so the secret file exists. The stack must be
    running. Safe to run more than once.

.EXAMPLE
    .\scripts\enable-grafana-sso.ps1
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ProjectRoot  = Split-Path -Parent $PSScriptRoot
$ComposeFile  = Join-Path $ProjectRoot 'docker-compose.prod.yml'
$EnvFile      = Join-Path $ProjectRoot '.env.prod'
$SecretFile   = Join-Path $ProjectRoot 'secrets/grafana_oauth_secret.txt'
$RealmExample = Join-Path $ProjectRoot 'prod/keycloak/stigman-realm.json.example'

if (-not (Test-Path $SecretFile -PathType Leaf)) { throw 'secrets/grafana_oauth_secret.txt is missing: run .\scripts\init-secrets.ps1 first.' }
$secret = ([System.IO.File]::ReadAllText($SecretFile)).Trim()

# Client definition from the realm example, with the real secret.
$example = Get-Content $RealmExample -Raw | ConvertFrom-Json
$client  = $example.clients | Where-Object { $_.clientId -eq 'grafana' } | Select-Object -First 1
if (-not $client) { throw "No grafana client in $RealmExample" }
$client.secret = $secret
$clientJson = $client | ConvertTo-Json -Depth 50 -Compress

$compose = @('compose', '--env-file', $EnvFile, '-f', $ComposeFile)

function Invoke-Kc([string]$Script, [string]$StdIn) {
    # Runs a shell script in the keycloak container; the admin password and the client
    # JSON never appear on a command line.
    $saved = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = $StdIn | & docker @compose exec -T keycloak sh -c $Script 2>&1
        return @{ Code = $LASTEXITCODE; Output = ($out | Out-String) }
    } finally { $ErrorActionPreference = $saved }
}

# Windows PowerShell can prefix piped input with a UTF-8 byte order mark, which Keycloak
# rejects: tr strips it (the client JSON is plain ASCII).
# No double quotes in these scripts: Windows PowerShell 5.1 mangles them on native command lines.
# The generated passwords are letters and digits only, so they need no quoting.
$login = 'kc=/opt/keycloak/bin/kcadm.sh; pw=$(cat /run/secrets/kc_admin_pw); $kc config credentials --config /tmp/kcadm.config --server http://localhost:8080/kc --realm master --user admin --password $pw >/dev/null && '

$find = Invoke-Kc ($login + '$kc get clients --config /tmp/kcadm.config -r stigman -q clientId=grafana --fields id --format csv --noquotes') ''
if ($find.Code -ne 0) { throw "Could not reach Keycloak (is the stack running?):`n$($find.Output)" }
$id = ($find.Output -split "`r?`n" | Where-Object { $_ -match '^[0-9a-f-]{36}$' } | Select-Object -First 1)

if ($id) {
    $r = Invoke-Kc ($login + "tr -d '\357\273\277' > /tmp/grafana-client.json && `$kc update clients/$id --config /tmp/kcadm.config -r stigman -f /tmp/grafana-client.json; rc=`$?; rm -f /tmp/grafana-client.json; exit `$rc") $clientJson
    if ($r.Code -ne 0) { throw "Updating the grafana client failed:`n$($r.Output)" }
    Write-Host 'Updated the grafana client in the stigman realm.'
} else {
    $r = Invoke-Kc ($login + 'tr -d ''\357\273\277'' > /tmp/grafana-client.json && $kc create clients --config /tmp/kcadm.config -r stigman -f /tmp/grafana-client.json; rc=$?; rm -f /tmp/grafana-client.json; exit $rc') $clientJson
    if ($r.Code -ne 0) { throw "Creating the grafana client failed:`n$($r.Output)" }
    Write-Host 'Created the grafana client in the stigman realm.'
}
Invoke-Kc 'rm -f /tmp/kcadm.config' '' | Out-Null

# Pick up the new environment and secret.
$ErrorActionPreference = 'Continue'   # docker writes progress to stderr
& docker @compose up -d --force-recreate grafana 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Restarting Grafana failed: run docker compose up -d grafana and check its logs.' }
Write-Host 'Grafana restarted with Keycloak sign-on. Open https://localhost and reload the Meta Dashboard.'
