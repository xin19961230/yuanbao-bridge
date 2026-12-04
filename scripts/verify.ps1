# 一键验证：服务端测试 + 协议/DOM 测试 + 构建 + 语法检查
# 用法：powershell -ExecutionPolicy Bypass -File scripts\verify.ps1
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

Write-Host "== pytest ==" -ForegroundColor Cyan
& .\venv\Scripts\python.exe -m pytest tests/ -q
if ($LASTEXITCODE -ne 0) { throw "pytest failed" }

Write-Host "== node tests ==" -ForegroundColor Cyan
npm test
if ($LASTEXITCODE -ne 0) { throw "node tests failed" }

Write-Host "== node agent tests ==" -ForegroundColor Cyan
npm run test:agent
if ($LASTEXITCODE -ne 0) { throw "node agent tests failed" }

Write-Host "== build userscript ==" -ForegroundColor Cyan
node userscript/build.mjs
if ($LASTEXITCODE -ne 0) { throw "build failed" }

Write-Host "== build agent userscript ==" -ForegroundColor Cyan
npm run build:agent
if ($LASTEXITCODE -ne 0) { throw "agent build failed" }

Write-Host "== syntax check ==" -ForegroundColor Cyan
node --check userscript/yuanbao-bridge.user.js
if ($LASTEXITCODE -ne 0) { throw "syntax check failed" }
node --check userscript/dist/yuanbao-local-agent.user.js
if ($LASTEXITCODE -ne 0) { throw "agent syntax check failed" }

Write-Host "ALL GREEN" -ForegroundColor Green
