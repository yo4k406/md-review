# core/*.js を md-review スキルの scripts/core/ にコピーする。
# core/ はこのリポジトリが正。スキル側の scripts/core/ は手で直さないこと。
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '..\core'
$dst = Join-Path $HOME '.claude\skills\md-review\scripts\core'
New-Item -ItemType Directory -Force $dst | Out-Null
Get-ChildItem $dst -Filter *.js | Remove-Item -Force
Copy-Item (Join-Path $src '*.js') $dst
Get-ChildItem $dst -Filter *.js | ForEach-Object { "  -> $($_.FullName)" }
