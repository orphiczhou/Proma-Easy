@echo off
REM ===== Proma-Easy win-port {{INSTANCE}} instance =====
REM Config dir %USERPROFILE%\{{CONFIG_DIR}} via PROMA_INSTANCE (win-port G1 patch).
set PROMA_INSTANCE={{INSTANCE}}
set PROMA_INSTANCE_NAME={{INSTANCE_NAME}}
set PROMA_DEV=1
if not exist "%USERPROFILE%\{{CONFIG_DIR}}\channels.json" (
  if exist "%USERPROFILE%\.proma\channels.json" (
    mkdir "%USERPROFILE%\{{CONFIG_DIR}}" 2>nul
    copy /y "%USERPROFILE%\.proma\channels.json" "%USERPROFILE%\{{CONFIG_DIR}}\channels.json" >nul
  )
)
start "{{TITLE}}" "%~dp0{{EXE}}" --remote-debugging-port={{CDP_PORT}} "--remote-allow-origins=*"
exit
