# Capribot

Bot de música para Discord: pone YouTube en un canal de voz. Se le pide un tema por nombre, por link o con una lista entera, y tiene cola, botones en cada tema y un DJ que, cuando se termina la cola, sigue con temas parecidos.

## Instalar (Windows 10 u 11)

1. **Bajalo.** Con Git: `git clone https://github.com/JuanIban/Capribot.git`. O desde esta página, en **Code → Download ZIP**; antes de descomprimir el .zip: clic derecho → Propiedades → tildar **Desbloquear**.
2. **Abrí `Instalador\Instalar.bat`.** Instala lo que falte: Node.js, Python, Git, los paquetes de Discord y yt-dlp. Cuando Windows pregunte si permitís cambios, tocá **Sí**.
3. **Pegá el token del bot** en `Programa\.env`, después del `=`.
4. **Prendelo** con `Programa\iniciar.bat`. Anda mientras esa ventana esté abierta.

## Actualizar

Abrí **`Instalador\Actualizar.bat`**. Baja la última versión de acá y vuelve a instalar lo que haga falta. Si el bot estaba prendido, lo cierra y lo vuelve a abrir.

No toca el token (`Programa\.env`), los ajustes del DJ y la despedida (`Programa\ajustes.json`) ni el `bot.log`: esos archivos no están en el repositorio.

## Para tener en cuenta

- El token es como una contraseña: nunca lo subas ni lo pases por un chat.
- Con el mismo token, el bot tiene que estar prendido en una sola PC a la vez.
- El manual completo (comandos, botones, el DJ, la despedida y qué hacer si algo falla) está en [LEEME.txt](LEEME.txt).
