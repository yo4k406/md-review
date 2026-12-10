# 配布用の zip を作る。
#   1. 画面一式を app/dist に組み立てる（build-front.mjs）
#   2. release ビルド（tauri build。インストーラは作らない）
#   3. release/md-review-app-<版>/ に md-review.exe と README.txt を置き、release/md-review-app-<版>.zip にする
#   4. 配る用のスキルフォルダ release/md-review-skill-<版>/md-review/ を作り、release/md-review-skill-<版>.zip にする
#      （zip を展開すると md-review/ が出てくるので、そのまま ~/.claude/skills/ に置ける）
#      （publish-skill.mjs で発行する。自分の設定 bin/md-review-data/ は入らない）
# 版は app/src-tauri/tauri.conf.json の version を使う。
$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $repo

# Rust が PATH に無い環境（rustup 直後など）でも動くように
$cargoBin = Join-Path $HOME '.cargo\bin'
if ((Test-Path $cargoBin) -and -not ($env:Path -split ';' -contains $cargoBin)) { $env:Path = "$cargoBin;$env:Path" }

$conf = Get-Content (Join-Path $repo 'app\src-tauri\tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $conf.version
$name = "md-review-app-$version"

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

# 配る用のスキル。フォルダごと渡せば、受け取った人は ~/.claude/skills/ に置くだけで使える
$skillsDir = Join-Path $out "md-review-skill-$version"
$skillDir = Join-Path $skillsDir 'md-review'
$skillZip = Join-Path $out "md-review-skill-$version.zip"
if (Test-Path $skillsDir) { Remove-Item $skillsDir -Recurse -Force }
# 以前の名前（md-review-<版>/・md-review-<版>.zip・skills/）で作ったものが残っていれば消す
foreach ($old in @("md-review-$version", "md-review-$version.zip", 'skills')) {
  $p = Join-Path $out $old
  if (Test-Path $p) { Remove-Item $p -Recurse -Force }
}
if (Test-Path $skillZip) { Remove-Item $skillZip -Force }
Invoke-Step 'skill' { node scripts/publish-skill.mjs --dest $skillDir | Out-Null }
Compress-Archive -Path $skillDir -DestinationPath $skillZip
$skillZipMB = '{0:N1}' -f ((Get-Item $skillZip).Length / 1MB)
Write-Host "== done: release\md-review-skill-$version.zip ($skillZipMB MB)"
