# 配布用の zip を作る。
#   1. 画面一式を app/dist に組み立てる（build-front.mjs）
#   2. release ビルド（tauri build。インストーラは作らない）
#   3. release/md-review-<版>/ に md-review.exe と README.txt を置き、zip にする
# 版は app/src-tauri/tauri.conf.json の version を使う。
$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $repo

# Rust が PATH に無い環境（rustup 直後など）でも動くように
$cargoBin = Join-Path $HOME '.cargo\bin'
if ((Test-Path $cargoBin) -and -not ($env:Path -split ';' -contains $cargoBin)) { $env:Path = "$cargoBin;$env:Path" }

$conf = Get-Content (Join-Path $repo 'app\src-tauri\tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $conf.version
$name = "md-review-$version"

function Invoke-Step([string]$label, [scriptblock]$block) {
  Write-Host "== $label"
  & $block
  if ($LASTEXITCODE -ne 0) { throw "$label failed (exit $LASTEXITCODE)" }
}

Invoke-Step 'build front' { node scripts/build-front.mjs }
# tauri CLI は進捗を stderr に出すので、ここだけ止めずに流す
$ErrorActionPreference = 'Continue'
Invoke-Step 'tauri build' { npm run tauri -- build --no-bundle --ci }
$ErrorActionPreference = 'Stop'

$exe = Join-Path $repo 'app\src-tauri\target\release\md-review.exe'
$out = Join-Path $repo 'release'
$dir = Join-Path $out $name
$zip = Join-Path $out "$name.zip"
if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }
if (Test-Path $zip) { Remove-Item $zip -Force }
New-Item -ItemType Directory -Force $dir | Out-Null
Copy-Item $exe $dir
Copy-Item (Join-Path $repo 'dist-files\README.txt') $dir
Compress-Archive -Path $dir -DestinationPath $zip

$exeMB = '{0:N1}' -f ((Get-Item (Join-Path $dir 'md-review.exe')).Length / 1MB)
$zipMB = '{0:N1}' -f ((Get-Item $zip).Length / 1MB)
Write-Host "== done: release\$name.zip ($zipMB MB, exe $exeMB MB)"
