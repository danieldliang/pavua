@echo off
setlocal
title pavua
set "NODE_OPTIONS="
set "NODE_PATH="
if exist "%ProgramFiles%\nodejs\node.exe" (
  "%ProgramFiles%\nodejs\node.exe" "%~dp0pavua.cjs" %*
) else (
  echo Install Node.js 22.19 or later from nodejs.org, then open pavua again.
  pause
  exit /b 1
)
if errorlevel 1 pause
