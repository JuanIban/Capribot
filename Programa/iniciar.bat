@echo off
title Bot de musica
cd /d "%~dp0"
echo Revisando si hay una version nueva de yt-dlp...
node actualizar-ytdlp.js
echo.
echo Prendiendo el bot. Para apagarlo, cerra esta ventana.
echo.
node bot.js
echo.
echo El bot se apago.
pause
