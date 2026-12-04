@echo off
setlocal
cd /d "%~dp0"
title Play Live - Ponte DXGI
echo ==========================================
echo  Play Live - ponte de captura DXGI
echo ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERRO] Node.js 22+ nao encontrado no PATH.
  goto :fim
)

node --env-file-if-exists=.env tools\capture-bridge\start.js
if errorlevel 1 (
  echo.
  echo [ERRO] A ponte DXGI foi encerrada com falha.
)

:fim
echo.
echo Ponte DXGI encerrada. Pressione qualquer tecla para fechar.
pause >nul
