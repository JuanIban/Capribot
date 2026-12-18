'use strict';
// Deja el bot listo en una PC: instala lo que falte (Python, y Node si está viejo) con winget,
// baja los paquetes de Discord, arma la carpeta "py" con yt-dlp y revisa el token.
// Trabaja sobre la carpeta "Programa", que está al lado de esta. Se puede correr las veces que haga falta.
// En Windows se abre con Instalar.bat (que instala Node si no está); en Linux, con "node instalar.js".
// Con la variable BOT_SIMULAR, muestra lo que instalaría con winget en vez de instalarlo (para probar).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WIN = process.platform === 'win32';
const PROGRAMA = path.resolve(__dirname, '..', 'Programa');
const CARPETA_PY = path.join(PROGRAMA, 'py');
const PY = WIN ? path.join(CARPETA_PY, 'Scripts', 'python.exe') : path.join(CARPETA_PY, 'bin', 'python');
const ENV = path.join(PROGRAMA, '.env');
const NODE_MINIMO = [22, 12];
const PYTHON_MINIMO = [3, 11];
const SIMULAR = Boolean(process.env.BOT_SIMULAR);

const alMenos = (v, min) => v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);
const paso = (n, texto) => console.log(`\n[${n}/6] ${texto}`);
function fallar(texto) {
  console.log(`\nNO SE PUDO TERMINAR: ${texto}`);
  process.exit(1);
}

// Los programas que se abren desde acá (npm, python) tienen que encontrar a este Node.
process.env.PATH = [path.dirname(process.execPath), process.env.PATH].join(path.delimiter);

// Después de instalar algo, Windows actualiza el PATH en el registro pero no en esta ventana: se vuelve a leer.
function refrescarPath() {
  if (!WIN) return;
  const leer = clave => {
    const r = spawnSync('reg', ['query', clave, '/v', 'Path'], { encoding: 'utf8', windowsHide: true });
    const m = r.stdout && r.stdout.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
    return m ? m[1].trim().replace(/%([^%]+)%/g, (todo, v) => process.env[v] ?? todo) : '';
  };
  const sistema = leer('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');
  const usuario = leer('HKCU\\Environment');
  process.env.PATH = [path.dirname(process.execPath), sistema, usuario, process.env.PATH].filter(Boolean).join(';');
}

// Instala (o actualiza) un programa con winget. Devuelve false si esta PC no tiene winget.
function instalarConWinget(nombre, args) {
  const comando = ['install', ...args, '-e', '--silent', '--accept-package-agreements', '--accept-source-agreements'];
  console.log(`  Instalo ${nombre} con winget (puede tardar unos minutos)...`);
  if (SIMULAR) {
    console.log(`  (simulacro) winget ${comando.map(a => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`);
    return true;
  }
  if (!WIN || spawnSync('winget', ['--version'], { windowsHide: true }).status !== 0) return false;
  spawnSync('winget', comando, { stdio: 'inherit' }); // si ya estaba, winget avisa y sigue: lo que importa es lo que se encuentra después
  refrescarPath();
  return true;
}

if (!fs.existsSync(path.join(PROGRAMA, 'package.json'))) {
  fallar(`no encuentro la carpeta "Programa" al lado de "Instalador" (busqué en ${PROGRAMA}).`);
}

// 1) Node (si no estaba, ya lo instaló Instalar.bat; acá se revisa que no sea viejo)
paso(1, 'Node.js');
const versionNode = process.versions.node.split('.').map(Number);
if (!alMenos(versionNode, NODE_MINIMO)) {
  console.log(`  Tenés Node ${process.versions.node} y hace falta ${NODE_MINIMO.join('.')} o más nuevo.`);
  if (!instalarConWinget('Node.js', ['--id', 'OpenJS.NodeJS.LTS'])) {
    fallar('bajá la versión LTS de https://nodejs.org, instalala y volvé a abrir Instalar.bat.');
  }
  fallar('Node quedó actualizado: cerrá esta ventana y volvé a abrir Instalar.bat para seguir.');
}
console.log(`  Node ${process.versions.node}: bien.`);

// 2) Python: el lanzador "py", "python" o las carpetas donde lo deja su instalador
paso(2, 'Python');
function probarPython(cmd, args) {
  const r = spawnSync(cmd, [...args, '-c', 'import sys;print(sys.version_info[0], sys.version_info[1], sys.executable)'],
    { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !r.stdout) return null; // no está (o es el atajo de la Microsoft Store)
  const [mayor, menor, ...ruta] = r.stdout.trim().split(' ');
  return { cmd, args, version: [Number(mayor), Number(menor)], ruta: ruta.join(' ') };
}
function carpetasPython() {
  const bases = [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python'), process.env.ProgramFiles || ''];
  const encontrados = [];
  for (const base of bases) {
    try {
      for (const d of fs.readdirSync(base)) {
        const exe = path.join(base, d, 'python.exe');
        if (/^Python3\d+$/i.test(d) && fs.existsSync(exe)) encontrados.push([exe, []]);
      }
    } catch { /* esa carpeta no existe */ }
  }
  return encontrados;
}
function buscarPython() {
  const candidatos = WIN ? [['py', ['-3']], ['python', []], ...carpetasPython()] : [['python3', []], ['python', []]];
  const hallados = candidatos.map(([cmd, args]) => probarPython(cmd, args)).filter(Boolean);
  const sirve = hallados.filter(p => alMenos(p.version, PYTHON_MINIMO))
    .sort((a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1])[0];
  return { sirve, viejo: hallados[0] };
}
let { sirve: python, viejo } = buscarPython();
if (!python || SIMULAR) {
  if (!python) console.log(viejo ? `  Tenés Python ${viejo.version.join('.')} y hace falta ${PYTHON_MINIMO.join('.')} o más nuevo.` : '  No está instalado.');
  const instalo = instalarConWinget('Python 3.13', ['--id', 'Python.Python.3.13',
    '--override', '/quiet InstallAllUsers=0 PrependPath=1 Include_launcher=1 Include_test=0']);
  if (!instalo && !python) {
    fallar(`esta PC no tiene winget. Bajá Python de https://www.python.org, instalalo marcando "Add python.exe to PATH" y volvé a abrir Instalar.bat.`);
  }
  python = python || buscarPython().sirve;
  if (!python) fallar('no se pudo instalar Python. Cerrá esta ventana y volvé a abrir Instalar.bat; si sigue, reiniciá la PC.');
}
console.log(`  Python ${python.version.join('.')} (${python.ruta}): bien.`);

// 3) Git: hace falta para Actualizar.bat (el bot anda sin él, así que si falla no se corta la instalación)
paso(3, 'Git (para actualizar el bot)');
const buscarGit = () => ['git', path.join(process.env.ProgramFiles || '', 'Git', 'cmd', 'git.exe')]
  .map(c => spawnSync(c, ['--version'], { encoding: 'utf8', windowsHide: true }))
  .find(r => r.status === 0);
let versionGit = buscarGit();
if (!versionGit || SIMULAR) {
  if (!versionGit) console.log('  No está instalado.');
  instalarConWinget('Git', ['--id', 'Git.Git']);
  versionGit = versionGit || buscarGit();
}
console.log(versionGit
  ? `  ${versionGit.stdout.trim()}: bien.`
  : '  No se pudo instalar: el bot anda igual, pero para actualizarlo con Actualizar.bat hace falta Git (https://git-scm.com).');

// 4) Paquetes de Discord (carpeta node_modules)
paso(4, 'Paquetes de Discord');
const npm = WIN // en Windows npm es un .cmd: va por la consola, con el comando entero
  ? spawnSync('npm install --no-fund --no-audit --no-update-notifier', { cwd: PROGRAMA, stdio: 'inherit', shell: true })
  : spawnSync('npm', ['install', '--no-fund', '--no-audit', '--no-update-notifier'], { cwd: PROGRAMA, stdio: 'inherit' });
if (npm.status !== 0 || !fs.existsSync(path.join(PROGRAMA, 'node_modules', 'discord.js'))) {
  fallar('no se pudieron bajar los paquetes de Discord. Revisá la conexión a internet y volvé a probar.');
}
console.log('  Listos.');

// 5) Carpeta "py" con yt-dlp. Si vino copiada de otra PC y no anda, se arma de nuevo.
paso(5, 'yt-dlp (lo que lee YouTube)');
const pyAnda = () => fs.existsSync(PY) && spawnSync(PY, ['-c', 'import sys'], { windowsHide: true }).status === 0;
if (fs.existsSync(CARPETA_PY) && !pyAnda()) {
  console.log('  La carpeta "py" no anda en esta PC (¿vino copiada de otra?): la armo de nuevo.');
  fs.rmSync(CARPETA_PY, { recursive: true, force: true });
}
if (!fs.existsSync(CARPETA_PY)) {
  const venv = spawnSync(python.cmd, [...python.args, '-m', 'venv', CARPETA_PY], { stdio: 'inherit', windowsHide: true });
  if (venv.status !== 0 || !pyAnda()) {
    fallar(WIN ? 'no se pudo armar la carpeta "py".' : 'no se pudo armar la carpeta "py" (en Debian/Ubuntu: sudo apt install python3-venv).');
  }
}
spawnSync(process.execPath, [path.join(PROGRAMA, 'actualizar-ytdlp.js')], { cwd: PROGRAMA, stdio: 'inherit' });
const ytdlp = spawnSync(PY, ['-m', 'yt_dlp', '--version'], { encoding: 'utf8', windowsHide: true });
if (ytdlp.status !== 0) fallar('no se pudo instalar yt-dlp. Revisá la conexión a internet y volvé a probar.');
console.log(`  yt-dlp ${ytdlp.stdout.trim()}: bien.`);

// 6) El token
paso(6, 'Token del bot');
if (!fs.existsSync(ENV)) {
  fs.writeFileSync(ENV, '# Pegá el token del bot después del = (en lugar de PEGAR_ACA_EL_TOKEN) y guardá.\n'
    + '# Es como una contraseña: no se lo pases a nadie.\nDISCORD_TOKEN=PEGAR_ACA_EL_TOKEN\n');
}
const linea = fs.readFileSync(ENV, 'utf8').match(/^\s*DISCORD_TOKEN\s*=\s*(.*)$/m);
const tieneToken = linea && linea[1].trim() && !/PEGAR_ACA/i.test(linea[1]);
console.log(tieneToken
  ? '  Está puesto.'
  : '  FALTA: abrí "Programa\\.env" con el Bloc de notas, pegá el token después del = y guardá.');

if (!process.env.BOT_DESDE_ACTUALIZAR) { // desde Actualizar.bat, el cierre lo dice actualizar.js
  const prender = WIN ? 'doble clic en Programa\\iniciar.bat' : 'en la carpeta Programa, node bot.js';
  console.log(`\nLISTO. ${tieneToken ? 'Para prenderlo' : 'Con el token puesto, para prenderlo'}: ${prender}.`);
  console.log('Acordate de apagar el bot en la otra PC: con el mismo token prendido en dos lados, contesta dos veces.');
}
