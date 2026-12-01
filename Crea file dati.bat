@echo off
rem Crea il file dati per l'app Censimento.
rem Doppio clic: usa l'export ASSET piu' recente in MAINSIM\File Data Manager\EXPORT.
rem Oppure trascina un export .xlsx sopra questo file per usare quello.
chcp 65001 >nul
set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" -X utf8 "%~dp0tools\crea_dati.py" %1
echo.
if errorlevel 1 (echo ERRORE: file dati non creato.) else (echo Fatto. Il file e' nella cartella "dati": copialo sul telefono e importalo dall'app.)
start "" "%~dp0dati"
pause
