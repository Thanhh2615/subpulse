param(
  [string]$Model = "small",
  [int]$Port = 8765,
  [ValidateSet("auto", "cuda", "cpu")]
  [string]$Device = "auto"
)

$ErrorActionPreference = "Stop"
$CompanionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $CompanionDir

$VenvPy = Join-Path $CompanionDir ".venv-whisper\Scripts\python.exe"

if (-not (Test-Path $VenvPy)) {
  $uv = Get-Command uv -ErrorAction SilentlyContinue
  if ($uv) {
    Write-Host "[SubPulse:Companion] Creating Python 3.12 virtualenv for Whisper wheels..."
    uv venv ".venv-whisper" --python 3.12
    if ($LASTEXITCODE -ne 0) {
      Write-Host "[SubPulse:Companion] Falling back to default Python runtime..."
      uv venv ".venv-whisper"
    }
    uv pip install --python $VenvPy -e ".[whisper]"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } else {
    python -m venv ".venv-whisper"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & $VenvPy -m pip install -e ".[whisper]"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
}

& $VenvPy -m subpulse_companion --host 127.0.0.1 --port $Port --model $Model --device $Device
