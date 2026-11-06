@echo off
REM ===== Proma-Easy win-port {{INSTANCE}} instance =====
REM PROMA_INSTANCE      : userData=%%APPDATA%%\Proma-{{INSTANCE}} + SingletonLock isolation (built-in, index.ts)
REM PROMA_INSTANCE_NAME : bridge instance id, belt-and-suspenders (agent-mcp-bridge.ts legacy var)
REM PROMA_DEV=1         : auto-update fully disabled (W24-4) + dev semantics
set PROMA_INSTANCE={{INSTANCE}}
set PROMA_INSTANCE_NAME={{INSTANCE_NAME}}
set PROMA_DEV=1
REM First-run bootstrap: reuse official channels.json (aligns with Linux start-dev.sh)
if not exist "%USERPROFILE%\{{CONFIG_DIR}}\channels.json" (
  if exist "%USERPROFILE%\.proma\channels.json" (
    mkdir "%USERPROFILE%\{{CONFIG_DIR}}" 2>nul
    copy /y "%USERPROFILE%\.proma\channels.json" "%USERPROFILE%\{{CONFIG_DIR}}\channels.json" >nul
  )
)
start "{{TITLE}}" "%~dp0{{EXE}}" --remote-debugging-port={{CDP_PORT}} "--remote-allow-origins=*"
exit
