'use strict';
// Actualiza el bot desde GitHub sin tocar el token (Programa\.env), los ajustes del modo DJ
// (Programa\ajustes.json) ni el bot.log: esos archivos no están en el repositorio, así que git no los pisa.
// Si el bot está prendido, lo cierra antes; Actualizar.bat lo vuelve a abrir al terminar (código de salida 3).
// CAPRIBOT_REPO cambia el repositorio (para probar con uno local).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WIN = process.platform === 'win32';
const RAIZ = path.resolve(__dirname, '..');
const REPO = process.env.CAPRIBOT_REPO || 'https://github.com/JuanIban/Capribot.git';
const RAMA = 'main';
const REABRIR = 3;

function fallar(texto) {
  console.log(`\nNO SE PUDO ACTUALIZAR: ${texto}`);
  process.exit(1);
}
const esperar = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Git: el del PATH o el que deja su instalador.
const GIT = ['git', path.join(process.env.ProgramFiles || '', 'Git', 'cmd', 'git.exe')]
  .find(c => spawnSync(c, ['--version'], { windowsHide: true }).status === 0);
if (!GIT) fallar('falta Git. Abrí Instalar.bat (lo instala) y después volvé a abrir Actualizar.bat.');
const git = (args, opciones = {}) => spawnSync(GIT, args, { cwd: RAIZ, encoding: 'utf8', windowsHide: true, ...opciones });

// 1) Si el bot está prendido, se cierra (con su ventana).
console.log('\n[1/3] Bot prendido');
function botsPrendidos() {
  if (!WIN) return [];
  const ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'bot\\.js' } | "
    + "ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.ParentProcessId); "
    + "'{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($p) { $p.Name } else { '-' }) }";
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  return (r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map(l => {
    const [pid, padre, nombrePadre] = l.trim().split(' ');
    return { pid, padre, nombrePadre };
  });
}
const prendidos = botsPrendidos();
for (const b of prendidos) {
  // Si lo abrió iniciar.bat, se cierra esa ventana entera; si no, solo el bot.
  const cerrar = /^cmd\.exe$/i.test(b.nombrePadre) ? b.padre : b.pid;
  spawnSync('taskkill', ['/PID', cerrar, '/T', '/F'], { windowsHide: true });
}
if (prendidos.length) {
  console.log('  Estaba prendido: lo cerré. Al terminar lo vuelvo a abrir.');
  esperar(1500); // que Windows suelte los archivos
} else {
  console.log('  No estaba prendido.');
}

// 2) Bajar la última versión de GitHub
console.log('\n[2/3] Última versión del bot');
let antes = null;
if (!fs.existsSync(path.join(RAIZ, '.git'))) {
  console.log('  Esta copia no vino de GitHub (por ejemplo, de un .zip): la conecto con el repositorio.');
  git(['init', '-q', '-b', RAMA]);
  git(['remote', 'add', 'origin', REPO]);
} else {
  antes = git(['rev-parse', 'HEAD']).stdout.trim() || null;
}
const bajada = git(['fetch', '-q', 'origin', RAMA], { stdio: ['ignore', 'inherit', 'inherit'] });
if (bajada.status !== 0) fallar('no pude bajar las novedades de GitHub. Revisá la conexión a internet y volvé a probar.');

if (!antes) {
  // Copia nueva o de un .zip: los archivos del bot quedan como en GitHub; .env, ajustes.json y bot.log no se tocan.
  const r = git(['checkout', '-q', '-f', '-B', RAMA, '--track', `origin/${RAMA}`]);
  if (r.status !== 0) fallar(`no pude dejar la carpeta como en GitHub (${(r.stderr || '').trim()}).`);
  const ultima = git(['log', '-1', '--format=%s (%cd)', '--date=format:%d/%m/%Y']).stdout.trim();
  console.log(`  Quedó con la última versión: ${ultima}`);
} else {
  // No se pisa nada que se haya cambiado a mano en los archivos del bot (por ejemplo, en la PC donde se programa).
  if (git(['status', '--porcelain', '--untracked-files=no']).stdout.trim()) {
    fallar('esta copia tiene cambios propios en los archivos del bot; no la actualizo para no pisarlos.');
  }
  const r = git(['merge', '-q', '--ff-only', `origin/${RAMA}`]);
  if (r.status !== 0) fallar('esta copia tiene cambios propios que no están en GitHub; no la actualizo para no pisarlos.');
  const despues = git(['rev-parse', 'HEAD']).stdout.trim();
  if (despues === antes) {
    console.log('  Ya estaba al día.');
  } else {
    console.log('  Novedades:');
    console.log(git(['log', '--reverse', '--format=    · %s', `${antes}..${despues}`]).stdout.trimEnd());
  }
}

// 3) Lo que haga falta instalar con la versión nueva (paquetes, yt-dlp...). Es el instalador nuevo, recién bajado.
console.log('\n[3/3] Instalación');
const inst = spawnSync(process.execPath, [path.join(__dirname, 'instalar.js')],
  { stdio: 'inherit', env: { ...process.env, BOT_DESDE_ACTUALIZAR: '1' } });
if (inst.status !== 0) process.exit(1);

console.log('\nACTUALIZADO. El token y los ajustes del modo DJ quedaron como estaban.');
if (prendidos.length) {
  console.log('Vuelvo a abrir el bot.');
  process.exit(REABRIR);
}
console.log('Para prenderlo: doble clic en Programa\\iniciar.bat.');
