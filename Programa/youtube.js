'use strict';
// Todo lo de YouTube pasa por yt-dlp: buscar, leer listas y sacar el audio.
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');

const MAX_LISTA = 100; // de una lista se toman hasta 100 temas
const ESPERA_MAXIMA = 60_000;

// yt-dlp: el de la carpeta py (Windows o Linux) o, si no está, el que haya instalado.
function comandoYtDlp() {
  if (process.env.YTDLP) return { cmd: process.env.YTDLP, previos: [] };
  const opciones = [
    path.join(__dirname, 'py', 'Scripts', 'python.exe'),
    path.join(__dirname, 'py', 'bin', 'python'),
  ];
  for (const p of opciones) if (fs.existsSync(p)) return { cmd: p, previos: ['-m', 'yt_dlp'] };
  return { cmd: 'yt-dlp', previos: [] };
}
const YTDLP = comandoYtDlp();

// yt-dlp necesita un intérprete de JavaScript para los desafíos de YouTube: usa este mismo Node.
// --force-ipv4: por IPv6 la conexión al servidor del audio a veces se queda colgada 20 s.
// --socket-timeout 6: si un pedido no contesta, reintenta a los 6 s (no a los 20 de siempre).
const BASE = [
  '--ignore-config', '--no-warnings', '--encoding', 'utf-8',
  '--js-runtimes', `node:${process.execPath}`,
  '--no-playlist', '--force-ipv4', '--socket-timeout', '6',
];

function correr(args) {
  return spawn(YTDLP.cmd, [...YTDLP.previos, ...BASE, ...args], {
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
}

// Corta yt-dlp y lo que haya abierto (en Windows el python del venv abre otro python).
function cortar(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => proc.kill());
  } else {
    proc.kill('SIGKILL');
  }
}

// El motivo de un error de yt-dlp, en corto.
function motivo(stderr) {
  const errores = String(stderr || '').split(/\r?\n/).filter(l => l.includes('ERROR:'));
  const l = (errores.pop() || '').replace(/^.*?ERROR:\s*/, '').replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, '');
  if (!l) return '';
  if (/not a bot/i.test(l)) return 'YouTube pidió confirmar que no es un bot. Probá de nuevo en un rato.';
  if (/confirm your age|age.restricted|inappropriate/i.test(l)) return 'el video tiene restricción de edad.';
  if (/private video/i.test(l)) return 'el video es privado.';
  if (/requested format is not available/i.test(l)) return 'YouTube no dio el audio de ese video.';
  if (/unavailable|not available|removed/i.test(l)) return 'el video no está disponible.';
  return l.slice(0, 180);
}

// Pide a yt-dlp la información en JSON (sin bajar nada).
function pedirJson(args) {
  return new Promise((resolve, reject) => {
    const proc = correr(['-J', '--flat-playlist', ...args]);
    let salida = '';
    let err = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', d => { salida += d; });
    proc.stderr.on('data', d => { err = (err + d).slice(-8000); });
    const reloj = setTimeout(() => { err += '\nERROR: YouTube tardó demasiado en responder.'; cortar(proc); }, ESPERA_MAXIMA);
    proc.on('error', e => { err += `\nERROR: no se pudo abrir yt-dlp (${e.message})`; });
    proc.on('close', code => {
      clearTimeout(reloj);
      if (code === 0) {
        try { return resolve(JSON.parse(salida)); } catch { /* sigue abajo */ }
      }
      reject(new Error(motivo(err) || 'YouTube no respondió.'));
    });
  });
}

const VIVO = new Set(['is_live', 'is_upcoming', 'post_live']);

function sePuede(e) {
  if (!e || !e.id) return false;
  if (e._type === 'url' && e.ie_key && e.ie_key !== 'Youtube') return false; // canales, pestañas…
  if (VIVO.has(e.live_status)) return false;
  if (/^\[(private|deleted) video\]$/i.test(e.title || '')) return false;
  return true;
}

function tema(e) {
  return {
    id: e.id,
    titulo: e.title || e.id,
    duracion: e.duration || null,
    url: `https://www.youtube.com/watch?v=${e.id}`,
  };
}

const ES_YOUTUBE = /(^|\.)(youtube\.com|youtu\.be)$/i;

// Link de un video que está dentro de una lista (watch?v=…&list=…, también los Mix de YouTube):
// se carga la lista entera, empezando por ese video; los que estaban antes van al final.
async function listaDesdeVideo(url, idVideo) {
  const info = await pedirJson(['--yes-playlist', '--playlist-end', String(MAX_LISTA * 2), '--', url.href]);
  if (info._type !== 'playlist') return null;
  const todos = (info.entries || []).filter(sePuede).map(tema);
  const desde = Math.max(0, todos.findIndex(t => t.id === idVideo));
  const temas = [...todos.slice(desde), ...todos.slice(0, desde)].slice(0, MAX_LISTA);
  return temas.length ? { temas, lista: info.title || 'sin nombre' } : null;
}

// Un texto (búsqueda) o un link de YouTube (video o lista) → { temas, lista?, aviso? }
async function buscar(texto) {
  if (/^https?:\/\//i.test(texto)) {
    let url;
    try { url = new URL(texto); } catch { throw new Error('ese link no es válido.'); }
    if (!ES_YOUTUBE.test(url.hostname)) throw new Error('por ahora solo funciona con links de YouTube.');
    const idLista = url.searchParams.get('list');
    const idVideo = url.searchParams.get('v') || (/youtu\.be$/i.test(url.hostname) ? url.pathname.slice(1) : null);
    let aviso;
    // "Me gusta" (LL, LM) y "Ver más tarde" (WL) son privadas de cada cuenta: ni se intenta.
    if (idLista && idVideo && ['LL', 'LM', 'WL'].includes(idLista)) {
      aviso = 'Esa lista es privada de tu cuenta de YouTube: puse solo el video.';
    } else if (idLista && idVideo) {
      try {
        const desdeLista = await listaDesdeVideo(url, idVideo);
        if (desdeLista) return desdeLista;
      } catch { /* la lista no se puede abrir (por ejemplo, es privada): va el video solo */ }
      aviso = 'No pude abrir la lista (¿es privada?): puse solo el video.';
    }
    const info = await pedirJson(['--playlist-end', String(MAX_LISTA), '--', texto]);
    if (info._type === 'playlist') {
      const temas = (info.entries || []).filter(sePuede).map(tema);
      if (!temas.length) throw new Error('esa lista no tiene videos que se puedan poner.');
      return { temas, lista: info.title || 'sin nombre' };
    }
    if (!sePuede(info)) throw new Error('las transmisiones en vivo no se pueden poner.');
    return { temas: [tema(info)], aviso };
  }
  // Búsqueda: de los primeros 5 resultados, el primero que no sea un vivo.
  const info = await pedirJson(['--', `ytsearch5:${texto}`]);
  const e = (info.entries || []).find(x => sePuede(x) && x.duration);
  if (!e) throw new Error('no encontré nada con eso.');
  return { temas: [tema(e)] };
}

// Temas parecidos a un video, para el DJ: la radio de YouTube Music de ese tema y, si no anda,
// el "Mix" de YouTube. Sin el tema mismo, sin vivos y sin videos largos (recopilados de una hora).
const MAX_PARECIDO = 10 * 60;
async function parecidos(idVideo) {
  const fuentes = [
    `https://music.youtube.com/watch?v=${idVideo}&list=RDAMVM${idVideo}`,
    `https://www.youtube.com/watch?v=${idVideo}&list=RD${idVideo}`,
  ];
  let error = null;
  for (const url of fuentes) {
    try {
      const info = await pedirJson(['--yes-playlist', '--playlist-end', '30', '--', url]);
      const temas = (info.entries || [])
        .filter(e => sePuede(e) && e.id !== idVideo && e.duration && e.duration <= MAX_PARECIDO)
        .map(tema);
      if (temas.length) return temas;
    } catch (e) {
      error = e;
    }
  }
  if (error) throw error;
  return [];
}

// Clientes de YouTube que se prueban, en orden. "visionos" entrega el audio en ~3 s;
// los de siempre ("default") hacen esperar la publicidad (6 a 30 s), por eso van de respaldo.
const CLIENTES = ['visionos', null];

// Abre el audio del video: yt-dlp lo manda por stdout en WebM/Opus, que Discord usa tal cual.
// Devuelve { stream, cortar(), terminado } — terminado se resuelve con { ok, motivo, llego } (llego: si mandó algo de audio).
function abrirAudio(url) {
  const stream = new PassThrough({ highWaterMark: 1 << 20 });
  stream.on('error', () => {});
  let err = '';
  let proc = null;
  let cortado = false;
  let llegoAlgo = false;
  let avisar;
  const terminado = new Promise(r => { avisar = r; });

  function intentar(n) {
    const args = ['-f', 'bestaudio[acodec=opus][ext=webm]', '-o', '-', '--quiet', '--no-progress'];
    if (CLIENTES[n]) args.push('--extractor-args', `youtube:player_client=${CLIENTES[n]}`);
    proc = correr([...args, '--', url]);
    let llego = false;
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', d => { err = (err + d).slice(-8000); });
    proc.stdout.on('error', () => {});
    proc.stdout.once('data', () => { llego = true; llegoAlgo = true; });
    proc.stdout.pipe(stream, { end: false });
    proc.on('error', e => { err += `\nERROR: no se pudo abrir yt-dlp (${e.message})`; });
    proc.on('close', code => {
      if (cortado) return;
      if (code !== 0 && !llego && n + 1 < CLIENTES.length) return intentar(n + 1);
      stream.end();
      avisar({ ok: code === 0, motivo: code === 0 ? '' : (motivo(err) || 'yt-dlp se cortó.'), llego: llegoAlgo });
    });
  }
  intentar(0);

  return {
    stream,
    terminado,
    cortar() {
      if (cortado) return;
      cortado = true;
      if (proc) { proc.stdout.unpipe(stream); cortar(proc); }
      stream.end();
      avisar({ ok: true, motivo: '', llego: llegoAlgo });
    },
  };
}

module.exports = { buscar, parecidos, abrirAudio, motivo };
