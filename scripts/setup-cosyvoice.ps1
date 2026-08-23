param(
  [string]$CosyVoiceRoot = "",
  [string]$ModelId = "FunAudioLLM/Fun-CosyVoice3-0.5B-2512"
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $CosyVoiceRoot) {
  $CosyVoiceRoot = Join-Path (Split-Path -Parent $projectRoot) "CosyVoice"
}
$python = Join-Path $projectRoot ".venv311\Scripts\python.exe"
if (-not (Test-Path $python)) { throw "项目 Python 环境不存在: $python" }

if (-not (Test-Path $CosyVoiceRoot)) {
  git clone --recursive https://github.com/FunAudioLLM/CosyVoice.git $CosyVoiceRoot
} else {
  git -C $CosyVoiceRoot submodule update --init --recursive
}

$modelDir = Join-Path $CosyVoiceRoot "pretrained_models\Fun-CosyVoice3-0.5B"
$env:COSYVOICE_ROOT = $CosyVoiceRoot
$env:COSYVOICE_MODEL_DIR = $modelDir
& $python -c "from modelscope import snapshot_download; snapshot_download('$ModelId', local_dir=r'$modelDir')"
if ($LASTEXITCODE -ne 0) { throw "CosyVoice 模型下载失败" }

Write-Output "CosyVoice ready: $modelDir"
