@echo off
rem Double-click to open the Message Archive merge page in your browser.
setlocal
pushd "%~dp0" || goto :end
if not exist merge_ui.py goto :alone
set "PY="
rem "python" can be a shortcut that only opens the Microsoft Store, so try each one before using it.
for %%P in ("py -3" "python" "python3") do if not defined PY %%~P -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>nul && set "PY=%%~P"
if not defined PY goto :nopython
%PY% merge_ui.py %*
if errorlevel 1 pause
goto :end

:alone
echo The rest of the tool is not next to this file.
echo If you opened it from inside a zip file, extract the whole folder first, then open it there.
pause
exit /b 1

:nopython
echo This needs Python 3.8 or later, which was not found on this computer.
echo Install it from https://www.python.org/downloads/ and then open this file again.
pause
exit /b 1

:end
