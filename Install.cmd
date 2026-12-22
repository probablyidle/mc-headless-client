@echo off
setlocal
cd /d "%~dp0"
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_DEBUG="
set "NODE_DEBUG_NATIVE="
set "PYTHONPATH="
set "PYTHONHOME="
set "PYTHONSTARTUP="
set "DEBUG="
set "NODE="
set "PYTHON="
for %%I in (node.exe) do set "NODE=%%~$PATH:I"
for /f "delims=" %%I in ('python -I -c "import sys; print(sys.executable)"') do set "PYTHON=%%I"
if not defined NODE (echo Install Node.js 24 first.& goto :failed)
if not defined PYTHON (echo Install Python 3.11 or newer with Tkinter first.& goto :failed)
"%NODE%" -e "if (Number(process.versions.node.split('.')[0]) < 24) process.exit(1)"
if errorlevel 1 (echo Node.js 24 or newer is required.& goto :failed)
"%PYTHON%" -I -c "import sys; raise SystemExit(sys.version_info < (3, 11))"
if errorlevel 1 (echo Python 3.11 or newer is required.& goto :failed)
for %%I in ("%NODE%") do set "NPMCLI=%%~dpInode_modules\npm\bin\npm-cli.js"
if not exist "%NPMCLI%" (echo Node.js npm installation missing.& goto :failed)
set "BEDROCK_LITE_PYTHON=%PYTHON%"
set "MC_HEADLESS_PROFILE=install-test"
"%PYTHON%" -I "%~dp0cache.py" self-test
if errorlevel 1 (echo Encryption test failed.& goto :failed)
"%PYTHON%" -I -c "import tkinter"
if errorlevel 1 (echo Tkinter is missing.& goto :failed)

call :install bedrock "%~dp0."
if errorlevel 1 goto :failed
call :install java "%~dp0java"
if errorlevel 1 goto :failed

echo.
echo Setup complete. Open MC Headless Client.exe.
if /i not "%~1"=="--no-pause" pause
exit /b 0

:install
set "MC_HEADLESS_EDITION=%~1"
pushd "%~2" || exit /b 1
echo.
echo Installing %MC_HEADLESS_EDITION%...
if exist "node_modules\.mc-headless-ready" del "node_modules\.mc-headless-ready"
"%NODE%" "%NPMCLI%" ci --ignore-scripts --no-fund --no-audit
if errorlevel 1 (echo Installation failed.& popd& exit /b 1)
"%NODE%" "%NPMCLI%" audit --omit=dev
if errorlevel 1 (echo Security audit needs review before signing in.& popd& exit /b 1)
if /i "%MC_HEADLESS_EDITION%"=="java" (
  "%NODE%" --test route.test.js
  if errorlevel 1 (echo Java routing tests failed.& popd& exit /b 1)
)
"%NODE%" client.js --self-test
if errorlevel 1 (echo Protocol self-test failed.& popd& exit /b 1)
echo ready> "node_modules\.mc-headless-ready"
popd
exit /b 0

:failed
echo.
echo Setup did not complete. Review the error above.
if /i not "%~1"=="--no-pause" pause
exit /b 1
