[CmdletBinding()]
param(
  [string]$Model = "small",
  [ValidateRange(1024, 65535)]
  [int]$Port = 8765,
  [ValidateSet("auto", "cuda", "cpu")]
  [string]$Device = "auto",
  [string]$ExtensionDir = "",
  [switch]$Reinstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$CompanionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvDir = Join-Path $CompanionDir ".venv-whisper"
$VenvPy = Join-Path $VenvDir "Scripts\python.exe"

function Invoke-NativeChecked {
  param(
    [Parameter(Mandatory = $true)]
    [scriptblock]$Command,
    [switch]$Quiet
  )
  # PowerShell 5.1 turns native stderr lines (e.g. uv progress output) into terminating
  # NativeCommandError when ErrorActionPreference is Stop. Run native tools under Continue,
  # route output directly to host (or suppress when -Quiet) so stdout never pollutes the
  # integer exit code return value.
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    if ($Quiet) {
      & $Command *> $null
    } else {
      & $Command | Out-Host
    }
    return [int]$LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

function Test-CompanionVenvReady {
  param([string]$PythonExe)
  if (-not (Test-Path -LiteralPath $PythonExe)) {
    return $false
  }
  $code = Invoke-NativeChecked -Quiet {
    & $PythonExe -c "import subpulse_companion, faster_whisper, numpy, websockets"
  }
  return ($code -eq 0)
}

function Find-CompatiblePython {
  $candidates = @()

  $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
  if ($pyLauncher) {
    $candidates += ,(@($pyLauncher.Source, "-3.12"))
    $candidates += ,(@($pyLauncher.Source, "-3.11"))
    $candidates += ,(@($pyLauncher.Source, "-3.10"))
    $candidates += ,(@($pyLauncher.Source, "-3"))
  }

  $pyCommands = Get-Command python -All -ErrorAction SilentlyContinue
  foreach ($cmd in $pyCommands) {
    if ($cmd.CommandType -ne "Application") { continue }
    if ($cmd.Source -match "WindowsApps") { continue }
    if ((Test-Path -LiteralPath $cmd.Source) -and ((Get-Item -LiteralPath $cmd.Source).Length -gt 0)) {
      $candidates += ,(@($cmd.Source))
    }
  }

  foreach ($cand in $candidates) {
    $exe = $cand[0]
    $prefixArgs = @()
    if ($cand.Count -gt 1) {
      $prefixArgs = $cand[1..($cand.Count - 1)]
    }
    $checkCode = Invoke-NativeChecked -Quiet {
      & $exe @prefixArgs -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"
    }
    if ($checkCode -eq 0) {
      return ,$cand
    }
  }
  return $null
}

$ResolvedExtensionDir = ""
if (-not [string]::IsNullOrWhiteSpace($ExtensionDir)) {
  $trimmedExtDir = $ExtensionDir.Trim()
  if ([System.IO.Path]::IsPathRooted($trimmedExtDir)) {
    $ResolvedExtensionDir = [System.IO.Path]::GetFullPath($trimmedExtDir)
  } else {
    $ResolvedExtensionDir = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).ProviderPath $trimmedExtDir))
  }
}

Push-Location -LiteralPath $CompanionDir
try {
  Write-Host "[SubPulse:Companion] Working directory: $CompanionDir"
  Write-Host "[SubPulse:Companion] [1/3] Checking Python runtime and virtual environment..."

  if ($Reinstall -and (Test-Path -LiteralPath $VenvDir)) {
    Write-Host "[SubPulse:Companion] Removing existing .venv-whisper due to -Reinstall..."
    Remove-Item -LiteralPath $VenvDir -Recurse -Force
  }

  $needsSetup = -not (Test-CompanionVenvReady -PythonExe $VenvPy)
  if ($needsSetup) {
    Write-Host "[SubPulse:Companion] [2/3] Setting up .venv-whisper and installing Faster-Whisper..."
    $uv = Get-Command uv -ErrorAction SilentlyContinue

    if ($uv) {
      if (-not (Test-Path -LiteralPath $VenvPy)) {
        Write-Host "[SubPulse:Companion] Creating Python 3.12 virtualenv via uv..."
        $rc = Invoke-NativeChecked { & $uv.Source venv ".venv-whisper" --python 3.12 }
        if ($rc -ne 0) {
          Write-Host "[SubPulse:Companion] Python 3.12 unavailable via uv; trying default Python..."
          $rc = Invoke-NativeChecked { & $uv.Source venv ".venv-whisper" }
          if ($rc -ne 0) {
            throw "Failed to create virtualenv with uv (exit code $rc). Install Python 3.12 or check internet connection."
          }
        }
      }
      Write-Host "[SubPulse:Companion] Installing companion packages via uv..."
      $pipRc = Invoke-NativeChecked { & $uv.Source pip install --python $VenvPy -e ".[whisper]" }
      if ($pipRc -ne 0) {
        throw "uv pip install failed (exit code $pipRc). Re-run with -Reinstall after checking network access."
      }
    } else {
      $pythonSpec = Find-CompatiblePython
      if (-not $pythonSpec) {
        Write-Host ""
        Write-Host "[SubPulse:Companion] ERROR: Python 3.10+ (or uv) was not found on this machine." -ForegroundColor Red
        Write-Host "Install one of the following in PowerShell, then reopen PowerShell and run this script again:" -ForegroundColor Yellow
        Write-Host "  Option A (Recommended, fastest): winget install --id astral-sh.uv -e"
        Write-Host "  Option B (Standard Python 3.12): winget install --id Python.Python.3.12 -e"
        exit 1
      }

      $pyExe = $pythonSpec[0]
      $pyArgs = @()
      if ($pythonSpec.Count -gt 1) {
        $pyArgs = $pythonSpec[1..($pythonSpec.Count - 1)]
      }

      if (-not (Test-Path -LiteralPath $VenvPy)) {
        Write-Host "[SubPulse:Companion] Creating virtualenv with $pyExe $($pyArgs -join ' ')..."
        $venvRc = Invoke-NativeChecked { & $pyExe @pyArgs -m venv ".venv-whisper" }
        if ($venvRc -ne 0) {
          throw "python -m venv failed (exit code $venvRc)."
        }
      }
      Write-Host "[SubPulse:Companion] Installing companion packages via pip..."
      $pipRc = Invoke-NativeChecked { & $VenvPy -m pip install -e ".[whisper]" }
      if ($pipRc -ne 0) {
        throw "pip install failed (exit code $pipRc). Tip: install uv (winget install astral-sh.uv) for prebuilt Python 3.12 wheels."
      }
    }

    if (-not (Test-CompanionVenvReady -PythonExe $VenvPy)) {
      throw "Virtualenv setup completed but required modules failed to import. Re-run with -Reinstall."
    }
  } else {
    Write-Host "[SubPulse:Companion] [2/3] Virtualenv .venv-whisper is ready."
  }

  Write-Host "[SubPulse:Companion] [3/3] Starting server on ws://127.0.0.1:$Port/ws/stream (model=$Model, device=$Device)..."
  Write-Host "[SubPulse:Companion] Note: First run downloads Whisper weights (500MB-3GB) and may take 1-3 minutes before printing Auth token."

  $companionArgs = @("-m", "subpulse_companion", "--host", "127.0.0.1", "--port", "$Port", "--model", $Model, "--device", $Device)
  if (-not [string]::IsNullOrWhiteSpace($ResolvedExtensionDir)) {
    $companionArgs += @("--extension-dir", $ResolvedExtensionDir)
  }
  $runRc = Invoke-NativeChecked {
    & $VenvPy @companionArgs
  }
  exit $runRc
} finally {
  Pop-Location
}
