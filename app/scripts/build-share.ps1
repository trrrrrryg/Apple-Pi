param([string]$Source = (Join-Path $PSScriptRoot '..'), [switch]$PrepareOnly, [string]$Version)
$ErrorActionPreference='Stop'
$root=(Resolve-Path "$PSScriptRoot\..").Path
$source=(Resolve-Path $Source).Path
& node "$root\scripts\sign-share.mjs" --check
if ($LASTEXITCODE -ne 0) {throw "No matching release key"}
$cache="$root\dist\share-cache"
$stage="$root\dist\share-$([guid]::NewGuid().ToString('N').Substring(0,8))"
New-Item -ItemType Directory -Force -Path $cache,$stage | Out-Null
Write-Output $stage
$seven=(Get-ChildItem "$env:LOCALAPPDATA\electron-builder\Cache\7zip@*" -Recurse -Filter 7za.exe | Select-Object -First 1).FullName
if (!$seven) {$seven=(Get-Command 7z.exe -ErrorAction Stop).Source}
function Expand-VerifiedTool($url,$digest,$dir) {
  $file=Join-Path $cache ($url.Split('/')[-1])
  if (!(Test-Path $file)) {
    curl.exe --fail --location --proto '=https' --retry 2 --max-time 300 $url -o "$file.part"
    if ($LASTEXITCODE -ne 0) {throw "Download failed $url"}
    Move-Item -LiteralPath "$file.part" -Destination $file
  }
  if ((Get-FileHash -LiteralPath $file).Hash -ne $digest) {throw "Unexpected SHA256 $file"}
  & $seven x -y "-o$stage\tools\$dir" $file | Out-Null
  if ($LASTEXITCODE -ne 0) {throw "Extraction failed $file"}
}
Expand-VerifiedTool 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe' '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391' 'git'
Expand-VerifiedTool 'https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip' 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931' 'rg'
Expand-VerifiedTool 'https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-x86_64-pc-windows-msvc.zip' '7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6' 'fd'
$compiler="$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $compiler /nologo /codepage:65001 /target:winexe /optimize+ "/out:$stage\tools\UpdateHandoff.exe" "$root\scripts\UpdateHandoff.cs"
if ($LASTEXITCODE -ne 0) {throw "Updater helper build failed"}
foreach ($name in 'rg','fd') {
  $bin=Get-ChildItem "$stage\tools\$name" -Recurse -File -Filter "$name.exe"
  if (@($bin).Count -ne 1) {throw "Missing $name"}
  Move-Item -LiteralPath $bin.FullName -Destination "$stage\tools"
}
foreach ($file in 'git\cmd\git.exe','git\bin\bash.exe','rg.exe','fd.exe') {
  if (!(Test-Path "$stage\tools\$file")) {throw "Missing $file"}
}
foreach ($name in 'main','renderer','preload','package.json','package-lock.json') {
  Copy-Item -LiteralPath "$source\$name" -Destination $stage -Recurse
}
New-Item -ItemType Directory -Path "$stage\scripts" | Out-Null
foreach ($name in 'channel-config.cjs','build-share.cjs','share-install.nsh','stable-public.txt') {
  Copy-Item -LiteralPath "$root\scripts\$name" -Destination "$stage\scripts"
}
Copy-Item -LiteralPath "$root\scripts\share-entry.cjs" -Destination "$stage\main"
# npm resolves the junction outside the staging project and can drop transitive
# dependencies. Keep a real module tree for the production dependency walk.
& robocopy.exe "$root\node_modules" "$stage\node_modules" /E /XJ /MT:12 /R:1 /W:1 /XD cpu-features /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) {throw "Dependency staging failed ($LASTEXITCODE)"}
if (!$PrepareOnly) {
  $previousVersion=$env:APPLE_PI_STABLE_VERSION
  if ($Version) {
    if ($Version -notmatch '^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$') {throw "Expected stable version x.y.z"}
    $env:APPLE_PI_STABLE_VERSION=$Version
  }
  Push-Location $root
  try {
    & "$root\node_modules\.bin\electron-builder.cmd" --projectDir $stage --config scripts/build-share.cjs --win nsis --x64 --publish never
    if ($LASTEXITCODE -ne 0) {throw 'NSIS build failed'}
    $setup=Get-ChildItem "$stage\dist\share" -Filter "ApplePi-Full-*-win-x64.exe"
    if (@($setup).Count -ne 1) {throw "Expected one full installer"}
    & node "$root\scripts\sign-share.mjs" $setup.FullName
    if ($LASTEXITCODE -ne 0) {throw "Signing failed"}
    if ($Version -and $setup.Name -ne "ApplePi-Full-$Version-win-x64.exe") {throw "Version mismatch"}
    Write-Output "GitHub Release tag: v$($setup.Name.Split('-')[2])"
  } finally { $env:APPLE_PI_STABLE_VERSION=$previousVersion; Pop-Location }
}
