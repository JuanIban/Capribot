'use strict';
// Actualiza yt-dlp (y su yt-dlp-ejs, en la versión que pide) desde PyPI, si hay una nueva.
// YouTube cambia seguido y yt-dlp lo va arreglando: por eso se corre en cada arranque.
// Algunos proveedores de internet bloquean files.pythonhosted.org en su DNS: se resuelve con un DNS público.
const https = require('node:https');
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const PY = process.platform === 'win32'
  ? path.join(__dirname, 'py', 'Scripts', 'python.exe')
  : path.join(__dirname, 'py', 'bin', 'python');

const publico = new dns.promises.Resolver();
publico.setServers(['8.8.8.8', '1.1.1.1']);

function buscarIp(host, opciones, cb) {
  publico.resolve4(host).then(
    ips => (opciones && opciones.all ? cb(null, ips.map(address => ({ address, family: 4 }))) : cb(null, ips[0], 4)),
    () => dns.lookup(host, opciones, cb),
  );
}

function bajar(url) {
  return new Promise((resolve, reject) => {
    const pedido = https.get(url, { lookup: buscarIp, timeout: 30_000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(bajar(new URL(res.headers.location, url).href));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`respuesta ${res.statusCode} de ${new URL(url).hostname}`));
      }
      const partes = [];
      res.on('data', d => partes.push(d));
      res.on('end', () => resolve(Buffer.concat(partes)));
      res.on('error', reject);
    });
    pedido.on('timeout', () => pedido.destroy(new Error('tardó demasiado')));
    pedido.on('error', reject);
  });
}

// Si la conexión se corta (pasa a veces), reintenta hasta 3 veces.
async function bajarConReintentos(url, intentos = 3) {
  for (let n = 1; ; n++) {
    try {
      return await bajar(url);
    } catch (e) {
      if (n >= intentos) throw e;
      await new Promise(r => setTimeout(r, 2000 * n));
    }
  }
}

function versionesInstaladas() {
  const out = execFileSync(PY, ['-c',
    "import importlib.metadata as m\nfor p in ('yt-dlp','yt-dlp-ejs'):\n  try: print(p, m.version(p))\n  except Exception: print(p, '-')",
  ], { encoding: 'utf8' });
  return Object.fromEntries(out.trim().split(/\r?\n/).map(l => l.trim().split(' ')));
}

async function infoPyPI(nombre, version) {
  const url = version ? `https://pypi.org/pypi/${nombre}/${version}/json` : `https://pypi.org/pypi/${nombre}/json`;
  return JSON.parse(await bajarConReintentos(url));
}

// Baja la rueda (.whl) y controla el sha256 que publica PyPI.
async function bajarRueda(info, carpeta) {
  const rueda = info.urls.find(u => u.packagetype === 'bdist_wheel' && u.filename.endsWith('-none-any.whl'));
  if (!rueda) throw new Error(`no encontré el archivo de ${info.info.name} ${info.info.version}`);
  const datos = await bajarConReintentos(rueda.url);
  const hash = crypto.createHash('sha256').update(datos).digest('hex');
  if (hash !== rueda.digests.sha256) throw new Error(`el archivo de ${info.info.name} no coincide con el de PyPI`);
  const archivo = path.join(carpeta, rueda.filename);
  fs.writeFileSync(archivo, datos);
  return archivo;
}

async function main() {
  if (!fs.existsSync(PY)) return console.log('No está la carpeta "py": no se actualiza yt-dlp.');
  const hay = versionesInstaladas();
  const ytdlp = await infoPyPI('yt-dlp');
  const pide = (ytdlp.info.requires_dist || []).map(r => r.match(/^yt-dlp-ejs==([\w.]+)/)).find(Boolean);
  const quiero = { 'yt-dlp': ytdlp.info.version, 'yt-dlp-ejs': pide ? pide[1] : hay['yt-dlp-ejs'] };

  const forzar = process.argv.includes('--forzar'); // reinstala aunque esté al día (para reparar)
  const cambian = Object.keys(quiero).filter(p => quiero[p] && (forzar || quiero[p] !== hay[p]));
  if (!cambian.length) return console.log(`yt-dlp al día (${hay['yt-dlp']}).`);

  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-'));
  try {
    const archivos = [];
    for (const p of cambian) {
      const info = p === 'yt-dlp' ? ytdlp : await infoPyPI(p, quiero[p]);
      archivos.push(await bajarRueda(info, carpeta));
    }
    execFileSync(PY, ['-m', 'pip', 'install', '--no-index', '--no-deps', '--disable-pip-version-check', '-q', ...(forzar ? ['--force-reinstall'] : []), ...archivos], { stdio: 'inherit' });
    for (const p of cambian) console.log(`Actualizado ${p}: ${hay[p]} → ${quiero[p]}`);
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
}

main().catch(e => console.log(`No pude actualizar yt-dlp (${e.message}). Sigue con la versión que hay.`));
