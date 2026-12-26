# Starts the ArtSCII runner on a Windows T3 host (deploy/runner/README.md) and restarts it after a crash.
# Run it as the T3 user, from any folder:
#   powershell -NoProfile -ExecutionPolicy Bypass -File deploy\runner\start-runner.ps1
# To start it at logon, register it once with Task Scheduler (README.md has the command).
# Ctrl+C stops the runner (exit 0); a job it held goes back to the queue when its lease runs out.
param(
  [string]$EnvFile = (Join-Path $env:LOCALAPPDATA 'artscii-runner\runner.env')
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$main = Join-Path $repo 'runner\src\main.ts'
if (-not (Test-Path -LiteralPath $EnvFile)) {
  throw "No runner env file at $EnvFile. Copy deploy\runner\runner.env.example there and fill it in, or pass -EnvFile."
}
if (-not (Test-Path -LiteralPath (Join-Path $repo 'node_modules'))) {
  throw "No node_modules in $repo. Run 'npm ci --omit=dev -w @artscii/runner' there first."
}
$node = (Get-Command node -ErrorAction Stop).Source
$major = [int](((& $node --version) -replace '^v', '').Split('.')[0])
if ($major -lt 24) {
  throw "The runner needs Node 24 or later (it runs TypeScript directly); $node is $(& $node --version)."
}

while ($true) {
  & $node "--env-file=$EnvFile" $main
  $code = $LASTEXITCODE
  if ($code -eq 0) { break }
  if ($code -eq 2) {
    # A refused token or a token for another host: restarting cannot fix it.
    Write-Error 'The runner stopped for good (exit 2): fix the token or ARTSCII_RUNNER_HOST_ID in the env file, then start it again.'
    exit 2
  }
  Write-Host "The runner exited with $code; starting it again in 10 s (Ctrl+C to stop)."
  Start-Sleep -Seconds 10
}
