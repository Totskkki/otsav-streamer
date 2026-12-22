# Builds the installer:  powershell -ExecutionPolicy Bypass -File .\build.ps1
# Needs: Node.js (already installed), Inno Setup 6 or 7 (https://jrsoftware.org/isdl.php)
# Optional: put ffmpeg.exe in .\ffmpeg\ to bundle it inside the installer.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Write-Host "1/4 Installing build tools..."
npm i -D esbuild typescript @types/node rcedit ssh2 @types/ssh2 | Out-Null

Write-Host "2/4 Bundling streamer.ts and setup.ts..."
New-Item -ItemType Directory -Force build | Out-Null
npx esbuild streamer.ts --bundle --platform=node --target=node20 --format=cjs --outfile=build/streamer.cjs
if ($LASTEXITCODE -ne 0) { throw "esbuild failed" }
npx esbuild setup.ts --bundle --platform=node --target=node20 --format=cjs "--external:cpu-features" "--external:*.node" --outfile=build/setup.cjs
if ($LASTEXITCODE -ne 0) { throw "esbuild failed (setup.ts)" }

Write-Host "3/4 Copying the Node runtime as otsav-streamer.exe..."
$node = (Get-Command node).Source
Copy-Item $node "build\otsav-streamer.exe" -Force

# Put the station logo and a proper name on the exe (shown in Task Manager). Not critical if it fails.
$rc = @'
import rcedit from "rcedit";
await rcedit("build/otsav-streamer.exe", {
  icon: "assets/app.ico",
  "version-string": {
    ProductName: "OtsAV Streamer",
    FileDescription: "OtsAV Shoutcast Streamer",
    CompanyName: "DevJoven",
    OriginalFilename: "otsav-streamer.exe",
    InternalName: "otsav-streamer"
  }
});
'@
Set-Content -Path "build\rcedit-run.mjs" -Value $rc -Encoding UTF8
node "build\rcedit-run.mjs"
if ($LASTEXITCODE -ne 0) { Write-Warning "Could not set the exe icon (the installer still works, Task Manager just shows the Node icon)." }
if (Test-Path "ffmpeg\ffmpeg.exe") {
  Copy-Item "ffmpeg\ffmpeg.exe" "build\ffmpeg.exe" -Force
  Write-Host "    (bundling ffmpeg.exe)"
}

Write-Host "4/4 Building the installer with Inno Setup..."
$candidates = @(
  "$env:ProgramFiles\Inno Setup 7\ISCC.exe",
  "$env:LOCALAPPDATA\Programs\Inno Setup 7\ISCC.exe",
  "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
  "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
  "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
)
$iscc = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw "Inno Setup not found. Install it from https://jrsoftware.org/isdl.php and run this again." }
& $iscc "installer.iss"
if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed" }

Write-Host ""
Write-Host "Done: output\OtsAV-Streamer-Setup.exe"
