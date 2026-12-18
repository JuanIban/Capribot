@echo off
title Actualizar el bot de musica
cd /d "%~dp0"
echo ==================================================
echo   Actualizar el bot de musica
echo ==================================================
echo Baja la ultima version de GitHub. No toca el token
echo ni los ajustes del modo DJ.

set "NODE=node"
where node >nul 2>nul
if not errorlevel 1 goto seguir
if not exist "%ProgramFiles%\nodejs\node.exe" goto sin_node
set "NODE=%ProgramFiles%\nodejs\node.exe"

:seguir
rem Todo en una sola linea: la actualizacion puede cambiar este mismo archivo mientras corre.
"%NODE%" actualizar.js & (if errorlevel 3 if not errorlevel 4 start "Bot de musica" "%~dp0..\Programa\iniciar.bat") & echo. & pause & exit /b

:sin_node
echo Falta Node.js: primero abri Instalar.bat.
echo.
pause
exit /b 1
