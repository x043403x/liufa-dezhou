@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "PY=.venv\Scripts\python.exe"
if not exist "%PY%" (
  echo [六发德州] 首次运行：正在创建虚拟环境并安装依赖...
  python -m venv .venv
  if errorlevel 1 goto fail
)
"%PY%" -c "import aiohttp" 2>nul
if errorlevel 1 (
  echo [六发德州] 正在安装依赖 aiohttp...
  "%PY%" -m pip install -r requirements.txt
  if errorlevel 1 goto fail
)

"%PY%" server.py %*
echo.
pause
goto :eof

:fail
echo.
echo 启动失败：请确认已安装 Python 3.10 或更高版本，并已加入 PATH。
pause
