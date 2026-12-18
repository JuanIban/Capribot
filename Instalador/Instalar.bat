@echo off
title Instalar el bot de musica
cd /d "%~dp0"
echo ==================================================
echo   Instalador del bot de musica
echo ==================================================
echo Instala lo que haga falta (Node.js, Python, Git, paquetes
echo y yt-dlp) y deja el bot listo en la carpeta Programa.
echo.

rem Con BOT_SIMULAR definida, muestra lo que instalaria con winget (para probar).
set "WINGET=winget"
if defined BOT_SIMULAR set "WINGET=echo   (simulacro) winget"
set "NODE=node"

where node >nul 2>nul
if not errorlevel 1 goto seguir

echo [Node.js] No esta instalado: lo instalo con winget (puede tardar unos minutos).
echo Si Windows pregunta si permitis cambios en el equipo, toca "Si".
echo.
where winget >nul 2>nul
if errorlevel 1 goto sin_winget
%WINGET% install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
if not exist "%ProgramFiles%\nodejs\node.exe" goto fallo_node
set "NODE=%ProgramFiles%\nodejs\node.exe"

:seguir
"%NODE%" instalar.js
echo.
pause
exit /b

:sin_winget
echo Esta PC no tiene winget para instalar Node.js solo.
echo Bajalo de https://nodejs.org (la version LTS), instalalo y volve a abrir Instalar.bat.
echo.
pause
exit /b 1

:fallo_node
echo No se pudo instalar Node.js. Volve a abrir Instalar.bat; si sigue, reinicia la PC
echo o instalalo a mano desde https://nodejs.org (la version LTS).
echo.
pause
exit /b 1
