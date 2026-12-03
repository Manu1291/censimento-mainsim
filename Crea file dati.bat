@echo off
rem Crea il file dati per l'app Censimento.
rem Doppio clic: si apre la finestra per scegliere l'export ASSET di MAINSIM (parte dalla cartella EXPORT).
rem Oppure trascina un export .xlsx sopra questo file per usare quello.
rem Poi chiede la cartella dove salvare il file dati e cerca da solo i file IMPORT del censimento gia' caricati
rem in MAINSIM (per non perdere le verifiche delle postazioni e degli asset creati nell'app).
chcp 65001 >nul
set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" -X utf8 "%~dp0tools\crea_dati.py" %1
echo.
if errorlevel 1 (echo ERRORE: file dati non creato.) else (echo Fatto. Copia il file sul telefono e importalo dall'app.)
pause
