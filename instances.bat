@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
chcp 65001 >nul
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

if not exist "%~dp0scripts\instances.py" goto missing_script
if defined AFK_PYTHON goto configured_python
if exist "%~dp0.venv\Scripts\python.exe" (
    set "AFK_INSTANCE_PYTHON=%~dp0.venv\Scripts\python.exe"
    goto check_venv
)

:find_python
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if "%errorlevel%"=="0" goto run_launcher
python -c "import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if "%errorlevel%"=="0" goto run_path_python
goto missing_python

:check_venv
"%AFK_INSTANCE_PYTHON%" -c "import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if "%errorlevel%"=="0" goto run_configured
goto find_python

:configured_python
set "AFK_INSTANCE_PYTHON=%AFK_PYTHON%"
if not exist "%AFK_INSTANCE_PYTHON%" goto missing_python

:check_python
"%AFK_INSTANCE_PYTHON%" -c "import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)" >nul 2>&1
if not "%errorlevel%"=="0" goto missing_python

:run_configured
if "%~1"=="" goto configured_menu
"%AFK_INSTANCE_PYTHON%" "%~dp0scripts\instances.py" %*
exit /b %errorlevel%

:configured_menu
"%AFK_INSTANCE_PYTHON%" "%~dp0scripts\instances.py" --menu
exit /b %errorlevel%

:run_launcher
if "%~1"=="" goto launcher_menu
py -3 "%~dp0scripts\instances.py" %*
exit /b %errorlevel%

:launcher_menu
py -3 "%~dp0scripts\instances.py" --menu
exit /b %errorlevel%

:run_path_python
if "%~1"=="" goto path_python_menu
python "%~dp0scripts\instances.py" %*
exit /b %errorlevel%

:path_python_menu
python "%~dp0scripts\instances.py" --menu
exit /b %errorlevel%

:missing_script
echo [AFKClass] scripts\instances.py is missing. Keep instances.bat in the repository root.
exit /b 2

:missing_python
echo [AFKClass] Python 3.12 or newer is required.
echo Install Python with the Windows launcher, or set AFK_PYTHON to python.exe.
if "%~1"=="" pause
exit /b 9009
