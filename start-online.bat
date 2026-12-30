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

echo [六发德州] 在线模式：通过 EMQX 公共 MQTT 中转联机（免注册、免服务器）
echo   1. 打开 http://localhost:8000 创建牌局（启动时会自动上传朋友用的单文件网页）
echo   2. 在等候页点「复制邀请链接」，把链接发给朋友
echo   3. 朋友用浏览器打开链接即可自动入座；也可以手动输入 6 位数字邀请码
echo   提示：保持本窗口开启；房主掉线或关闭窗口后牌桌会解散
echo.
"%PY%" build_standalone.py
if errorlevel 1 goto fail
echo.
"%PY%" server.py --bridge %*
echo.
pause
goto :eof

:fail
echo.
echo 启动失败：请确认已安装 Python 3.10 或更高版本，并已加入 PATH。
pause
