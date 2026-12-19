'use strict';
// Bot de música para Discord: pone YouTube en un canal de voz.
// Cada tema que suena tiene su panel con botones. Con el DJ prendido, al terminar la cola sigue con temas parecidos.
const path = require('node:path');
const fs = require('node:fs');
const util = require('node:util');
const {
  Client, Events, GatewayIntentBits, SlashCommandBuilder, MessageFlags,
  PermissionFlagsBits, OAuth2Scopes, escapeMarkdown,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource, entersState,
  AudioPlayerStatus, VoiceConnectionStatus, StreamType, NoSubscriberBehavior,
} = require('@discordjs/voice');
const youtube = require('./youtube');

// ---------- Configuración ----------
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* sin .env */ }
const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
if (!TOKEN || /PEGAR_ACA/i.test(TOKEN)) {
  console.error('Falta el token del bot: abrí el archivo ".env" y pegá el token después del = (ver LEEME.txt).');
  process.exit(1);
}

const SALIR_SIN_MUSICA = 5 * 60_000; // cuando termina el último tema, se va a los 5 minutos sin música
const MINUTOS_SIN_MUSICA = SALIR_SIN_MUSICA / 60_000;
const SALIR_SI_QUEDA_SOLO = 60_000;  // si queda solo en el canal, se va al minuto
const MOSTRAR_EN_COLA = 10;
const MAX_HISTORIAL = 50;            // temas que recuerda para "Anterior"
const MAX_SONARON = 1000;            // temas que recuerda para que el DJ no los repita
const DJ_PREPARA_A_LOS = 10_000;     // con el último tema de la cola sonando, a los 10 s el DJ ya busca el siguiente

// ---------- Ayudas ----------
// Lo que se muestra en la ventana también queda en bot.log (pasado 1 MB, el anterior queda como bot.log.1).
const ARCHIVO_LOG = process.env.BOT_LOG || path.join(__dirname, 'bot.log');
function log(...partes) {
  console.log(new Date().toLocaleTimeString('es-AR', { hour12: false }), ...partes);
  try {
    if (fs.existsSync(ARCHIVO_LOG) && fs.statSync(ARCHIVO_LOG).size > 1_000_000) fs.renameSync(ARCHIVO_LOG, `${ARCHIVO_LOG}.1`);
    fs.appendFileSync(ARCHIVO_LOG, `${new Date().toLocaleString('es-AR', { hour12: false })} ${util.format(...partes)}\n`);
  } catch { /* si no se puede escribir el archivo, sigue igual */ }
}
function duracion(seg) {
  if (!seg) return '';
  seg = Math.round(seg);
  const h = Math.floor(seg / 3600);
  const m = Math.floor((seg % 3600) / 60);
  const s = String(seg % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
const nombre = t => escapeMarkdown(t.titulo).replace(/[[\]]/g, '');
const enlace = t => `[${nombre(t)}](<${t.url}>)`;
const conDuracion = t => (t.duracion ? `${enlace(t)} · ${duracion(t.duracion)}` : enlace(t));
const copia = t => ({ id: t.id, titulo: t.titulo, duracion: t.duracion, url: t.url, pidioId: t.pidioId, dj: t.dj });
const SIN_MENCIONES = { parse: [] };

// ---------- Ajustes por servidor, guardados en ajustes.json ----------
// djAuto: el DJ prendido o apagado · despedida: el mensaje propio al irse (si no hay, va el de siempre).
const ARCHIVO_AJUSTES = process.env.BOT_AJUSTES || path.join(__dirname, 'ajustes.json');
let ajustes = {};
try { ajustes = JSON.parse(fs.readFileSync(ARCHIVO_AJUSTES, 'utf8')); } catch { /* todavía no hay */ }
// Lo del modo DJ de antes (roles que manejaban la música) ya no se usa: se borra al guardar.
for (const a of Object.values(ajustes)) {
  if (a && typeof a === 'object') { delete a.djRoles; delete a.dj; }
}
function ajustesDe(guildId) {
  if (!ajustes[guildId]) ajustes[guildId] = {};
  return ajustes[guildId];
}
function guardarAjustes() {
  const temporal = `${ARCHIVO_AJUSTES}.tmp`;
  fs.writeFileSync(temporal, JSON.stringify(ajustes, null, 2));
  fs.renameSync(temporal, ARCHIVO_AJUSTES);
}
const djPrendido = guildId => Boolean(ajustesDe(guildId).djAuto);

// ---------- Una cola por servidor ----------
const colas = new Map();

function crearCola(guild, canalVoz, canalTexto) {
  const cola = {
    guildId: guild.id,
    canalVozId: canalVoz.id,
    canalTexto,
    temas: [],
    historial: [],
    actual: null,
    repetir: 'no',        // 'no' | 'tema' | 'cola'
    audio: null,
    conexion: null,
    cerrada: false,
    panel: null,          // { mensaje, tema }: el mensaje con los botones del tema que suena
    proximoPanel: null,   // si lo pidió un botón o un comando, el panel siguiente sale por ahí
    relojInactivo: null,
    relojSolo: null,
    relojDj: null,
    sugerencia: null,     // { semilla, temas, fallo, promesa }: los parecidos al último tema, que el DJ ya buscó
    yaSonaron: new Set(), // ids de lo que sonó, para que el DJ no lo repita
    fallosDj: 0,          // temas del DJ seguidos que no se pudieron poner
    buscandoDj: null,     // la búsqueda del DJ que se está esperando, con la cola ya terminada
  };
  cola.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
  cola.player.on(AudioPlayerStatus.Playing, (_antes, ahora) => {
    if (ahora.resource?.metadata) ahora.resource.metadata.empezo = true;
  });
  cola.player.on(AudioPlayerStatus.Idle, () => {
    if (cola.cerrada) return;
    const t = cola.actual;
    // Un tema del que no llegó audio no cuenta como que sonó (el reproductor igual lo da por empezado).
    const sono = Boolean(t && t.empezo && !t.fallo);
    if (t?.dj && !sono && !t.saltado) cola.fallosDj++;
    else if (sono) cola.fallosDj = 0;
    if (sono) {
      if (cola.repetir === 'tema' && !t.saltado) {
        cola.temas.unshift(copia(t)); // vuelve a sonar el mismo
      } else if (!t.sinHistorial) {
        cola.historial.push(copia(t));
        if (cola.historial.length > MAX_HISTORIAL) cola.historial.shift();
        if (cola.repetir === 'cola') cola.temas.push(copia(t)); // vuelve al final de la cola
      }
    }
    cortarAudio(cola);
    const via = cola.proximoPanel;
    cola.proximoPanel = null;
    siguiente(cola, via);
  });
  cola.player.on('error', e => log('Error de audio:', e.message));
  colas.set(guild.id, cola);
  return cola;
}

function avisar(cola, texto) {
  cola.canalTexto?.send({ content: texto, allowedMentions: SIN_MENCIONES })
    .catch(e => log('No pude escribir en el canal:', e.message));
}

// Un emoji propio de algún servidor del bot, por nombre (por ejemplo "rojito"), listo para mandar.
// Si es de otro servidor y en ese canal no puede usar emojis externos, devuelve '' (si no, saldría ":rojito:" en texto).
function emoji(canal, nombreEmoji) {
  const iguales = client.emojis.cache.filter(e => e.name?.toLowerCase() === nombreEmoji && e.available !== false);
  const delServidor = iguales.find(e => e.guild?.id === canal?.guild?.id);
  if (delServidor) return delServidor.toString();
  const deOtro = iguales.first();
  const yo = canal?.guild?.members?.me;
  if (deOtro && yo && canal.permissionsFor?.(yo)?.has(PermissionFlagsBits.UseExternalEmojis)) return deOtro.toString();
  return '';
}

// En un texto escrito a mano, cada :nombre: de un emoji de los servidores del bot pasa a ser ese emoji.
// Si no hay ninguno con ese nombre, queda como se escribió. Los <:nombre:id> ya armados no se tocan.
function conEmojis(canal, texto) {
  return texto.replace(/(?<!<a?):(\w{2,32}):(?!\d+>)/g, (todo, n) => emoji(canal, n.toLowerCase()) || todo);
}

// El mensaje al irse: el que pusieron con /despedida-msg o, si no hay, el de siempre.
const DESPEDIDA_DE_SIEMPRE = 'Me desconecto por inactividad. Bye bye 👋';
function textoDespedida(guildId, canal) {
  const propio = ajustesDe(guildId).despedida;
  if (propio) return conEmojis(canal, propio);
  return `${DESPEDIDA_DE_SIEMPRE} ${emoji(canal, 'rojito')}`.trim();
}

// Se va solo (5 minutos sin música, o quedó solo en el canal): saluda y sale.
function despedirse(cola) {
  avisar(cola, textoDespedida(cola.guildId, cola.canalTexto));
  cerrar(cola);
}

function cortarAudio(cola) {
  if (cola.audio) cola.audio.cortar();
  cola.audio = null;
}

function parar(cola, reloj) {
  if (cola[reloj]) clearTimeout(cola[reloj]);
  cola[reloj] = null;
}

function mezclar(lista) {
  for (let k = lista.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [lista[k], lista[j]] = [lista[j], lista[k]];
  }
}

// ---------- El panel con botones ----------
const enPausa = cola => cola.player.state.status === AudioPlayerStatus.Paused;
const REPETIR = { no: 'Repetir: no', tema: 'Repetir: tema', cola: 'Repetir: cola' };
const PROXIMO_REPETIR = { no: 'tema', tema: 'cola', cola: 'no' };
const TEXTO_REPETIR = { no: 'Ya no se repite nada.', tema: 'Se repite este tema.', cola: 'Se repite toda la cola.' };

function botones(cola) {
  const pausado = enPausa(cola);
  const control = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('musica:anterior').setLabel('⏮ Anterior')
      .setStyle(ButtonStyle.Secondary).setDisabled(!cola.historial.length),
    new ButtonBuilder().setCustomId('musica:pausa').setLabel(pausado ? '▶ Seguir' : '⏸ Pausa')
      .setStyle(pausado ? ButtonStyle.Success : ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('musica:siguiente').setLabel('⏭ Siguiente').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('musica:parar').setLabel('⏹ Parar').setStyle(ButtonStyle.Danger),
  );
  const colaFila = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('musica:repetir').setLabel(`🔁 ${REPETIR[cola.repetir]}`)
      .setStyle(cola.repetir === 'no' ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId('musica:mezclar').setLabel('🔀 Mezclar').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('musica:dj').setLabel(`🎧 DJ: ${djPrendido(cola.guildId) ? 'prendido' : 'apagado'}`)
      .setStyle(djPrendido(cola.guildId) ? ButtonStyle.Success : ButtonStyle.Secondary),
  );
  return [control, colaFila];
}

function contenidoPanel(cola, nota) {
  const t = cola.actual;
  let linea = `**Sonando:** ${conDuracion(t)}${enPausa(cola) ? ' · en pausa' : ''}`;
  if (t.dj) linea += `\n-# 🎧 Lo puso el DJ: parecido a ${nombre({ titulo: t.dj })}`;
  return { content: nota ? `${nota}\n${linea}` : linea, components: botones(cola), allowedMentions: SIN_MENCIONES };
}

// Al panel de un tema que ya pasó se le sacan los botones.
function retirarPanel(cola) {
  const p = cola.panel;
  cola.panel = null;
  if (p?.mensaje) cerrarMensaje(p.mensaje, p.tema);
}
function cerrarMensaje(mensaje, tema) {
  mensaje.edit({ content: `${tema.fallo ? 'No se pudo poner' : 'Sonó'}: ${conDuracion(tema)}`, components: [], allowedMentions: SIN_MENCIONES })
    .catch(e => log('No pude sacar los botones del panel:', e.message));
}

// Muestra el panel del tema.
// via: { i, modo: 'update' | 'reply' | 'editReply', nota } — si no, sale como mensaje nuevo en el canal.
function publicar(cola, datos, tema, via) {
  const mismoMensaje = via?.modo === 'update';
  if (mismoMensaje) cola.panel = null; else retirarPanel(cola);
  const nuevo = tema ? { mensaje: null, tema } : null;
  cola.panel = nuevo;

  let envio;
  if (mismoMensaje) envio = via.i.update(datos).then(() => via.i.message);
  else if (via?.modo === 'editReply') envio = via.i.editReply(datos);
  else if (via?.modo === 'reply') envio = via.i.reply({ ...datos, withResponse: true }).then(r => r.resource?.message);
  else if (cola.canalTexto) envio = cola.canalTexto.send(datos);
  else envio = Promise.resolve(null);

  envio.then(mensaje => {
    if (!nuevo || !mensaje) return;
    nuevo.mensaje = mensaje;
    // Si mientras se mandaba ya pasó a otro tema, este panel queda viejo.
    if (cola.panel !== nuevo) cerrarMensaje(mensaje, tema);
  }).catch(e => log('No pude mostrar el panel:', e.message));
}

function actualizarPanel(cola) {
  if (cola.panel?.mensaje && cola.actual) {
    cola.panel.mensaje.edit(contenidoPanel(cola)).catch(e => log('No pude actualizar el panel:', e.message));
  }
}

// ---------- Reproducción ----------
// Pone el próximo tema de la cola. Si no hay: con el DJ prendido busca uno parecido al último;
// si no, se queda callado y a los 5 minutos sin música se va.
function siguiente(cola, via) {
  const t = cola.temas.shift() || null;
  cola.actual = t;
  if (!t) {
    const ultimo = cola.historial.at(-1);
    if (djPrendido(cola.guildId) && ultimo) {
      if (cola.fallosDj < 3) return seguirConDj(cola, ultimo, via);
      log('El DJ no pudo poner 3 temas seguidos: se queda quieto hasta que pidan otro tema.');
    }
    return quedarseSinMusica(cola, via);
  }
  parar(cola, 'relojInactivo');
  cola.yaSonaron.delete(t.id);
  cola.yaSonaron.add(t.id);
  if (cola.yaSonaron.size > MAX_SONARON) cola.yaSonaron.delete(cola.yaSonaron.values().next().value);
  const audio = youtube.abrirAudio(t.url);
  cola.audio = audio;
  audio.terminado.then(({ ok, motivo, llego }) => {
    if (!ok && !llego) t.fallo = true;
    // si falla uno que puso el DJ, no avisa: busca otro (queda en bot.log)
    if (!ok && !llego && !t.saltado && !cola.cerrada && !t.dj) avisar(cola, `No pude poner ${enlace(t)}: ${motivo}`);
    if (!ok) log('Falló:', t.titulo, '-', motivo);
  });
  cola.player.play(createAudioResource(audio.stream, { inputType: StreamType.WebmOpus, metadata: t }));
  publicar(cola, contenidoPanel(cola, via?.nota), t, via);
  log(t.dj ? 'Sonando (lo puso el DJ):' : 'Sonando:', t.titulo);
  parar(cola, 'relojDj');
  cola.relojDj = setTimeout(() => { cola.relojDj = null; if (cola.actual === t) prepararDj(cola); }, DJ_PREPARA_A_LOS);
}

// Se terminó la cola: no avisa nada. Al panel del último tema se le sacan los botones
// y, si nadie pide otro tema, a los 5 minutos se despide.
function quedarseSinMusica(cola, via) {
  if (via?.modo === 'update' && cola.panel?.mensaje && cola.panel.mensaje.id === via.i.message?.id) {
    // tocaron ⏭ en el último tema: ese mismo mensaje queda como "Sonó: …"
    const p = cola.panel;
    cola.panel = null;
    via.i.update({ content: `Sonó: ${conDuracion(p.tema)}`, components: [], allowedMentions: SIN_MENCIONES })
      .catch(e => log('No pude sacar los botones del panel:', e.message));
  } else {
    retirarPanel(cola);
    // a un botón o un comando hay que contestarle igual (Discord da 3 segundos)
    if (via?.modo === 'update') via.i.deferUpdate().catch(() => {});
    else if (via?.modo === 'reply') via.i.reply({ content: via.nota || 'Listo.', allowedMentions: SIN_MENCIONES }).catch(e => log('No pude contestar:', e.message));
    else if (via?.modo === 'editReply') via.i.editReply({ content: via.nota || 'Listo.', allowedMentions: SIN_MENCIONES }).catch(e => log('No pude contestar:', e.message));
  }
  if (!cola.relojInactivo) {
    cola.relojInactivo = setTimeout(() => {
      cola.relojInactivo = null;
      // si el DJ está buscando, no se va: cuando termine de buscar, o pone un tema o vuelve a esperar 5 minutos
      if (cola.cerrada || cola.actual || cola.buscandoDj) return;
      despedirse(cola);
    }, SALIR_SIN_MUSICA);
  }
}

// ---------- El DJ: temas parecidos al último ----------
// Busca (una sola vez por tema) los parecidos a "semilla". Si la búsqueda falló, la próxima vez la repite.
function pedirParecidos(cola, semilla) {
  const s = cola.sugerencia;
  if (s && s.semilla === semilla.id && !s.fallo) return s;
  const nueva = { semilla: semilla.id, temas: null, fallo: false, promesa: null };
  nueva.promesa = youtube.parecidos(semilla.id).then(
    temas => { nueva.temas = temas; },
    e => { nueva.temas = []; nueva.fallo = true; log(`El DJ no pudo buscar parecidos a ${semilla.titulo}:`, e.message); },
  );
  cola.sugerencia = nueva;
  return nueva;
}

// Con el DJ prendido y el último tema de la cola sonando, ya deja buscados los parecidos,
// así cuando termina el próximo arranca enseguida.
function prepararDj(cola) {
  if (cola.cerrada || !cola.actual || cola.temas.length || cola.repetir !== 'no') return;
  if (!djPrendido(cola.guildId)) return;
  pedirParecidos(cola, cola.actual);
}

// Se terminó la cola con el DJ prendido: pone uno parecido al último que sonó.
function seguirConDj(cola, semilla, via) {
  const s = pedirParecidos(cola, semilla);
  if (s.temas) return ponerParecido(cola, s.temas, semilla, via);
  // Todavía lo está buscando: se contesta ya (como si terminara la cola) y el panel sale como mensaje nuevo.
  cola.buscandoDj = s;
  quedarseSinMusica(cola, via);
  s.promesa.then(() => {
    if (cola.buscandoDj === s) cola.buscandoDj = null;
    if (cola.cerrada || cola.actual || cola.temas.length) return; // mientras tanto pidieron otro tema o lo pararon
    if (!djPrendido(cola.guildId)) return quedarseSinMusica(cola, null);
    ponerParecido(cola, s.temas, semilla, null);
  });
}

function ponerParecido(cola, lista, semilla, via) {
  // El primero que no haya sonado; si sonaron todos, uno que no esté entre los últimos 20.
  const ultimos = new Set(cola.historial.slice(-20).map(t => t.id));
  const elegido = lista.find(t => !cola.yaSonaron.has(t.id)) || lista.find(t => !ultimos.has(t.id));
  if (!elegido) {
    if (lista.length) log(`El DJ no encontró nada nuevo parecido a ${semilla.titulo}.`);
    return quedarseSinMusica(cola, via);
  }
  cola.temas.push({ ...elegido, pidioId: null, dj: semilla.titulo });
  siguiente(cola, via);
}

// Corta el tema que suena y pasa al próximo; el panel nuevo sale por "via".
function saltar(cola, via) {
  cola.actual.saltado = true;
  cola.proximoPanel = via;
  cola.player.stop(true); // dispara Idle en el momento → siguiente()
  const sinUsar = cola.proximoPanel;
  cola.proximoPanel = null;
  return sinUsar; // si quedó sin usar, quien llamó tiene que contestar
}

// Vuelve al tema anterior; el que sonaba queda primero en la cola.
function volver(cola, via) {
  const previo = cola.historial.pop();
  const t = cola.actual;
  t.sinHistorial = true;
  if (cola.repetir === 'cola') {
    // al terminar, el anterior se había vuelto a poner al final: se saca de ahí para que no quede dos veces
    for (let k = cola.temas.length - 1; k >= 0; k--) {
      if (cola.temas[k].id === previo.id) { cola.temas.splice(k, 1); break; }
    }
  }
  cola.temas.unshift(copia(previo), copia(t));
  return saltar(cola, via);
}

// Corta todo y sale del canal.
function cerrar(cola) {
  if (cola.cerrada) return;
  cola.cerrada = true;
  if (cola.actual) cola.actual.saltado = true;
  retirarPanel(cola);
  cola.temas = [];
  cola.actual = null;
  parar(cola, 'relojInactivo');
  parar(cola, 'relojSolo');
  parar(cola, 'relojDj');
  cortarAudio(cola);
  cola.player.stop(true);
  if (cola.conexion && cola.conexion.state.status !== VoiceConnectionStatus.Destroyed) cola.conexion.destroy();
  if (colas.get(cola.guildId) === cola) colas.delete(cola.guildId);
  log('Salí del canal de voz.');
}

async function conectar(cola, canal) {
  const conexion = joinVoiceChannel({
    channelId: canal.id,
    guildId: canal.guild.id,
    adapterCreator: canal.guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  cola.conexion = conexion;
  conexion.subscribe(cola.player);
  conexion.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      // Si lo movieron de canal, se vuelve a conectar solo.
      await Promise.race([
        entersState(conexion, VoiceConnectionStatus.Signalling, 5_000),
        entersState(conexion, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      cerrar(cola); // lo sacaron del canal
    }
  });
  conexion.on(VoiceConnectionStatus.Destroyed, () => cerrar(cola));
  conexion.on('error', e => log('Error de la conexión de voz:', e.message));
  await entersState(conexion, VoiceConnectionStatus.Ready, 20_000);
}

// Si en el canal quedó solo el bot, se va al minuto.
function revisarSiQuedoSolo(cola, guild) {
  const canal = guild.channels.cache.get(cola.canalVozId);
  const gente = canal?.members?.filter(m => !m.user.bot).size ?? 0;
  if (gente > 0) return parar(cola, 'relojSolo');
  if (cola.relojSolo) return;
  cola.relojSolo = setTimeout(() => {
    cola.relojSolo = null;
    if (cola.cerrada) return;
    despedirse(cola);
  }, SALIR_SI_QUEDA_SOLO);
}

// ---------- Comandos ----------
const opcionTema = (o, nombreOpcion, descripcion) => o.setName(nombreOpcion).setDescription(descripcion)
  .setRequired(true).setMinValue(1).setAutocomplete(true);

const COMANDOS = [
  new SlashCommandBuilder().setName('play').setDescription('Pone una canción de YouTube')
    .addStringOption(o => o.setName('cancion')
      .setDescription('Nombre de la canción, o link de un video o de una lista de YouTube')
      .setRequired(true)),
  new SlashCommandBuilder().setName('skip').setDescription('Pasa a la próxima canción'),
  new SlashCommandBuilder().setName('pausa').setDescription('Pausa la música'),
  new SlashCommandBuilder().setName('seguir').setDescription('Sigue después de la pausa'),
  new SlashCommandBuilder().setName('cola').setDescription('Muestra lo que suena y lo que sigue'),
  new SlashCommandBuilder().setName('stop').setDescription('Corta la música, vacía la cola y sale del canal'),
  new SlashCommandBuilder().setName('repetir').setDescription('Repite el tema que suena, toda la cola, o nada')
    .addStringOption(o => o.setName('modo').setDescription('Qué repetir').setRequired(true).addChoices(
      { name: 'Nada (apagado)', value: 'no' },
      { name: 'Este tema', value: 'tema' },
      { name: 'Toda la cola', value: 'cola' },
    )),
  new SlashCommandBuilder().setName('mezclar').setDescription('Mezcla los temas de la cola'),
  new SlashCommandBuilder().setName('sacar').setDescription('Saca un tema de la cola')
    .addIntegerOption(o => opcionTema(o, 'tema', 'El tema que sale (escribí parte del nombre o el número)')),
  new SlashCommandBuilder().setName('mover').setDescription('Cambia de lugar un tema de la cola')
    .addIntegerOption(o => opcionTema(o, 'tema', 'El tema que se mueve'))
    .addIntegerOption(o => opcionTema(o, 'lugar', 'El lugar adonde va (1 = el próximo)')),
  new SlashCommandBuilder().setName('saltar_a').setDescription('Salta directo a un tema de la cola')
    .addIntegerOption(o => opcionTema(o, 'tema', 'El tema que querés que suene ahora')),
  new SlashCommandBuilder().setName('vaciar').setDescription('Vacía la cola (el tema que suena sigue)'),
  new SlashCommandBuilder().setName('dj').setDescription('Prende o apaga el DJ: al terminar la cola, sigo con temas parecidos al último'),
  new SlashCommandBuilder().setName('despedida-msg').setDescription('Cambia el mensaje que digo cuando me voy por inactividad')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(o => o.setName('mensaje').setDescription('Lo que voy a decir (los emojis del servidor van con :nombre:)')
      .setMaxLength(1000))
    .addBooleanOption(o => o.setName('original').setDescription('True = vuelvo al mensaje de siempre')),
  new SlashCommandBuilder().setName('help').setDescription('Muestra los comandos del bot'),
].map(c => c.toJSON());

// Los ids de los comandos de cada servidor, para que /help los muestre como links que se tocan.
const idsComandos = new Map(); // guildId → Map(nombre → id)
function mencion(guildId, nombreComando, sub) {
  const id = idsComandos.get(guildId)?.get(nombreComando);
  const texto = sub ? `${nombreComando} ${sub}` : nombreComando;
  return id ? `</${texto}:${id}>` : `\`/${texto}\``;
}

const soloVos = (i, texto) => i.reply({ content: texto, flags: MessageFlags.Ephemeral, allowedMentions: SIN_MENCIONES });
const responder = (i, texto) => i.reply({ content: texto, allowedMentions: SIN_MENCIONES });

// La cola del servidor, si hay algo sonando; si no, contesta y devuelve null.
function colaSonando(i) {
  const cola = colas.get(i.guildId);
  if (cola?.actual) return cola;
  soloVos(i, 'No está sonando nada.').catch(() => {});
  return null;
}
// Un número de tema de la cola (1, 2, 3…); si no existe, contesta y devuelve 0.
function numeroDeTema(i, cola, opcion) {
  const n = i.options.getInteger(opcion, true);
  if (n >= 1 && n <= cola.temas.length) return n;
  soloVos(i, cola.temas.length ? `La cola tiene ${cola.temas.length} tema(s): elegí un número del 1 al ${cola.temas.length}.` : 'La cola está vacía.').catch(() => {});
  return 0;
}

async function cmdPlay(i) {
  const texto = i.options.getString('cancion', true).trim();
  const canal = i.member?.voice?.channel;
  if (!canal) return soloVos(i, 'Entrá a un canal de voz y volvé a pedirla.');
  const ocupado = c => c && c.canalVozId !== canal.id;
  if (ocupado(colas.get(i.guildId))) {
    return soloVos(i, `Estoy en <#${colas.get(i.guildId).canalVozId}>. Entrá ahí, o usá /stop.`);
  }
  const permisos = canal.permissionsFor(i.guild.members.me);
  if (!permisos?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    return soloVos(i, 'No tengo permiso para entrar o hablar en ese canal.');
  }

  await i.deferReply();
  let res;
  try {
    res = await youtube.buscar(texto);
  } catch (e) {
    return i.editReply({ content: `No pude: ${e.message}`, allowedMentions: SIN_MENCIONES });
  }
  for (const t of res.temas) t.pidioId = i.user.id;

  let cola = colas.get(i.guildId);
  if (ocupado(cola)) return i.editReply(`Estoy en <#${cola.canalVozId}>. Entrá ahí, o usá /stop.`);
  if (!cola) {
    cola = crearCola(i.guild, canal, i.channel);
    try {
      await conectar(cola, canal);
    } catch (e) {
      log('No pude entrar al canal de voz:', e.message);
      cerrar(cola);
      return i.editReply('No pude entrar al canal de voz. Probá de nuevo.');
    }
  }
  if (i.channel) cola.canalTexto = i.channel;

  const antes = cola.temas.length;
  cola.temas.push(...res.temas);
  cola.fallosDj = 0;
  parar(cola, 'relojInactivo');
  log(`/play de ${i.user.username}:`, texto);
  const deLista = res.lista ? `la lista **${escapeMarkdown(res.lista)}** (${res.temas.length} temas)` : '';

  if (!cola.actual) {
    // No sonaba nada: la respuesta al /play es el panel del primer tema.
    return siguiente(cola, { i, modo: 'editReply', nota: res.lista ? `Puse ${deLista}.` : res.aviso });
  }
  const respuesta = res.lista ? `Sumé a la cola ${deLista}.`
    : `En la cola (${antes + 1}°): ${conDuracion(res.temas[0])}${res.aviso ? `\n${res.aviso}` : ''}`;
  return i.editReply({ content: respuesta, allowedMentions: SIN_MENCIONES });
}

function cmdSkip(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  const nota = `Salteé ${enlace(cola.actual)}.`;
  if (saltar(cola, { i, modo: 'reply', nota })) return responder(i, nota);
}

function cmdPausa(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  if (enPausa(cola)) return soloVos(i, 'Ya está en pausa. Usá /seguir.');
  if (!cola.player.pause()) return soloVos(i, 'Todavía está cargando el tema. Probá en un segundo.');
  actualizarPanel(cola);
  return responder(i, 'En pausa. Usá /seguir para continuar.');
}

function cmdSeguir(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  if (!enPausa(cola)) return soloVos(i, 'No está en pausa.');
  cola.player.unpause();
  actualizarPanel(cola);
  return responder(i, 'Sigue la música.');
}

function cmdCola(i) {
  const cola = colas.get(i.guildId);
  if (!cola?.actual && !cola?.temas.length) return soloVos(i, 'La cola está vacía.');
  const lineas = [];
  if (cola.actual) lineas.push(`**Sonando:** ${conDuracion(cola.actual)}${enPausa(cola) ? ' · en pausa' : ''}`);
  if (cola.temas.length) {
    lineas.push('**Siguen:**');
    cola.temas.slice(0, MOSTRAR_EN_COLA).forEach((t, n) => lineas.push(`${n + 1}. ${conDuracion(t)}`));
    const resto = cola.temas.length - MOSTRAR_EN_COLA;
    const total = cola.temas.reduce((s, t) => s + (t.duracion || 0), 0);
    lineas.push(`${resto > 0 ? `…y ${resto} más. ` : ''}${cola.temas.length} en la cola · ${duracion(total)}`);
  }
  if (cola.repetir !== 'no') lineas.push(`🔁 ${TEXTO_REPETIR[cola.repetir]}`);
  if (djPrendido(i.guildId)) lineas.push('🎧 DJ prendido: cuando se termine la cola, sigo con temas parecidos.');
  let texto = lineas.join('\n');
  if (texto.length > 1990) texto = `${texto.slice(0, 1985)}…`;
  return responder(i, texto);
}

function cmdStop(i) {
  const cola = colas.get(i.guildId);
  if (!cola) return soloVos(i, 'No estoy en ningún canal.');
  cerrar(cola);
  return responder(i, 'Listo: corté la música y salí del canal.');
}

function cmdRepetir(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  cola.repetir = i.options.getString('modo', true);
  actualizarPanel(cola);
  prepararDj(cola);
  return responder(i, TEXTO_REPETIR[cola.repetir]);
}

function cmdMezclar(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  if (cola.temas.length < 2) return soloVos(i, 'Para mezclar hacen falta al menos 2 temas en la cola.');
  mezclar(cola.temas);
  return responder(i, `Mezclé la cola (${cola.temas.length} temas).`);
}

function cmdSacar(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  const n = numeroDeTema(i, cola, 'tema');
  if (!n) return;
  const t = cola.temas[n - 1];
  cola.temas.splice(n - 1, 1);
  prepararDj(cola);
  return responder(i, `Saqué de la cola: ${enlace(t)}`);
}

function cmdMover(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  const desde = numeroDeTema(i, cola, 'tema');
  if (!desde) return;
  const hasta = numeroDeTema(i, cola, 'lugar');
  if (!hasta) return;
  const [t] = cola.temas.splice(desde - 1, 1);
  cola.temas.splice(hasta - 1, 0, t);
  return responder(i, `Moví ${enlace(t)} al lugar ${hasta}°.`);
}

function cmdSaltarA(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  const n = numeroDeTema(i, cola, 'tema');
  if (!n) return;
  const salteados = cola.temas.splice(0, n - 1);
  if (cola.repetir === 'cola') cola.temas.push(...salteados);
  const nota = `Salté al ${n}° de la cola.`;
  if (saltar(cola, { i, modo: 'reply', nota })) return responder(i, nota);
}

function cmdVaciar(i) {
  const cola = colaSonando(i);
  if (!cola) return;
  if (!cola.temas.length) return soloVos(i, 'La cola ya está vacía.');
  const cuantos = cola.temas.length;
  cola.temas = [];
  prepararDj(cola);
  return responder(i, `Vacié la cola (${cuantos} tema${cuantos === 1 ? '' : 's'}). Sigue sonando ${enlace(cola.actual)}.`);
}

// Prende o apaga el DJ del servidor (queda guardado). Devuelve cómo quedó.
function cambiarDj(guildId, quien) {
  const a = ajustesDe(guildId);
  a.djAuto = !a.djAuto;
  guardarAjustes();
  const cola = colas.get(guildId);
  if (cola) cola.fallosDj = 0;
  log(`${quien} ${a.djAuto ? 'prendió' : 'apagó'} el DJ.`);
  return a.djAuto;
}

const DJ_PRENDIDO = 'DJ prendido: cuando se termine la cola, sigo con temas parecidos al último que sonó.';
async function cmdDj(i) {
  const prendido = cambiarDj(i.guildId, i.user.username);
  const cola = colas.get(i.guildId);
  const activa = cola && !cola.cerrada ? cola : null;
  if (activa?.actual) actualizarPanel(activa);
  if (!prendido) return responder(i, 'DJ apagado: cuando se termine la cola, no sigo con otros temas.');
  if (activa?.actual) {
    prepararDj(activa);
    return responder(i, DJ_PRENDIDO);
  }
  // Ya se había terminado la cola y sigue en el canal: arranca ahora con uno parecido al último.
  const ultimo = activa?.historial.at(-1);
  if (ultimo) {
    await responder(i, `DJ prendido: sigo con temas parecidos a ${enlace(ultimo)}.`);
    return seguirConDj(activa, ultimo, null);
  }
  return responder(i, DJ_PRENDIDO);
}

// El mensaje al irse por inactividad: uno propio, o volver al de siempre. Sin nada, muestra cuál está.
function cmdDespedida(i) {
  const a = ajustesDe(i.guildId);
  const mensaje = (i.options.getString('mensaje') || '').trim();
  const cita = () => textoDespedida(i.guildId, i.channel).split('\n').map(l => `> ${l}`).join('\n');
  if (i.options.getBoolean('original')) {
    delete a.despedida;
    guardarAjustes();
    log(`${i.user.username} volvió al mensaje de despedida de siempre.`);
    return soloVos(i, `Listo: vuelvo al mensaje de siempre.\n${cita()}`);
  }
  if (!mensaje) {
    return soloVos(i, `Cuando me voy por inactividad digo${a.despedida ? '' : ' (es el de siempre)'}:\n${cita()}\n`
      + `-# Para cambiarlo, escribí el mensaje en ${mencion(i.guildId, 'despedida-msg')}. Para volver al de siempre, poné original en True.`);
  }
  a.despedida = mensaje;
  guardarAjustes();
  log(`${i.user.username} cambió el mensaje de despedida.`);
  return soloVos(i, `Listo. Cuando me vaya por inactividad voy a decir:\n${cita()}`);
}

// La lista de comandos; solo la ve quien la pide.
function cmdHelp(i) {
  const c = (...partes) => mencion(i.guildId, ...partes);
  const lineas = [
    `## Comandos de ${client.user?.username ?? 'el bot'}`,
    '**Música**',
    `${c('play')} — pone una canción: el nombre, o el link de un video o de una lista de YouTube`,
    `${c('skip')} — pasa a la próxima`,
    `${c('pausa')} · ${c('seguir')} — pausa y sigue`,
    `${c('cola')} — lo que suena y lo que sigue`,
    `${c('stop')} — corta todo y sale del canal`,
    '',
    '**La cola**',
    `${c('repetir')} — nada, este tema o toda la cola`,
    `${c('mezclar')} — mezcla los temas que siguen`,
    `${c('sacar')} — saca un tema de la cola`,
    `${c('mover')} — cambia un tema de lugar`,
    `${c('saltar_a')} — salta directo a un tema de la cola`,
    `${c('vaciar')} — vacía la cola (el tema que suena sigue)`,
    '',
    '**El DJ**',
    `${c('dj')} — prende o apaga el DJ: cuando se termina la cola, sigo con temas parecidos al último que sonó`,
    '',
    '**Botones** (en el mensaje de cada tema)',
    '⏮ Anterior · ⏸ Pausa · ⏭ Siguiente · ⏹ Parar · 🔁 Repetir · 🔀 Mezclar · 🎧 DJ',
  ];
  if (i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    lineas.push('', '**Ajustes**', `${c('despedida-msg')} — cambia el mensaje con el que me despido`);
  }
  lineas.push('', `-# DJ ${djPrendido(i.guildId) ? 'prendido' : 'apagado'}. Si no hay más música, me voy a los ${MINUTOS_SIN_MUSICA} minutos; también si quedo solo en el canal.`);
  return soloVos(i, lineas.join('\n'));
}

const ACCIONES = {
  play: cmdPlay, skip: cmdSkip, pausa: cmdPausa, seguir: cmdSeguir, cola: cmdCola, stop: cmdStop,
  repetir: cmdRepetir, mezclar: cmdMezclar, sacar: cmdSacar, mover: cmdMover, saltar_a: cmdSaltarA, vaciar: cmdVaciar,
  dj: cmdDj, 'despedida-msg': cmdDespedida, help: cmdHelp,
};

// Mientras escriben el tema en /sacar, /mover o /saltar_a, Discord muestra la cola para elegir.
async function autocompletar(i) {
  const cola = colas.get(i.guildId);
  const buscado = String(i.options.getFocused() ?? '').toLowerCase();
  const opciones = (cola?.temas || [])
    .map((t, n) => ({ name: `${n + 1}. ${t.titulo}`.slice(0, 100), value: n + 1 }))
    .filter(o => !buscado || o.name.toLowerCase().includes(buscado))
    .slice(0, 25);
  return i.respond(opciones);
}

// ---------- Botones del panel ----------
async function botonTocado(i) {
  const accion = i.customId.slice('musica:'.length);
  const cola = colas.get(i.guildId);
  // Un panel viejo (de un tema que ya pasó, o de antes de reiniciar el bot): se le sacan los botones.
  if (!cola?.actual || cola.panel?.mensaje?.id !== i.message.id) {
    return i.update({ components: [] });
  }
  log(`${i.user.username} tocó ${accion}.`);

  if (accion === 'pausa') {
    if (enPausa(cola)) cola.player.unpause(); else cola.player.pause();
    return i.update(contenidoPanel(cola));
  }
  if (accion === 'siguiente') {
    if (saltar(cola, { i, modo: 'update' })) return i.deferUpdate();
    return;
  }
  if (accion === 'anterior') {
    if (!cola.historial.length) return soloVos(i, 'No hay un tema anterior.');
    if (volver(cola, { i, modo: 'update' })) return i.deferUpdate();
    return;
  }
  if (accion === 'repetir') {
    cola.repetir = PROXIMO_REPETIR[cola.repetir];
    prepararDj(cola);
    return i.update(contenidoPanel(cola));
  }
  if (accion === 'dj') {
    cambiarDj(i.guildId, i.user.username);
    prepararDj(cola);
    return i.update(contenidoPanel(cola));
  }
  if (accion === 'mezclar') {
    if (cola.temas.length < 2) return soloVos(i, 'Para mezclar hacen falta al menos 2 temas en la cola.');
    mezclar(cola.temas);
    return responder(i, `Mezclé la cola (${cola.temas.length} temas).`);
  }
  if (accion === 'parar') {
    cola.panel = null; // este mismo mensaje se cambia acá abajo
    cerrar(cola);
    return i.update({ content: `Paré la música y salí del canal (lo paró ${escapeMarkdown(i.user.displayName)}).`, components: [], allowedMentions: SIN_MENCIONES });
  }
  return i.deferUpdate();
}

// ---------- Discord ----------
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

async function registrarComandos(guild) {
  try {
    const registrados = await guild.commands.set(COMANDOS);
    idsComandos.set(guild.id, new Map(registrados.map(cmd => [cmd.name, cmd.id])));
    log(`Comandos listos en "${guild.name}".`);
  } catch (e) {
    log(`No pude cargar los comandos en "${guild.name}":`, e.message);
  }
}

client.once(Events.ClientReady, async c => {
  log(`Conectado como ${c.user.tag}. Está en ${c.guilds.cache.size} servidor(es).`);
  const invitacion = c.generateInvite({
    scopes: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands],
    permissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak],
  });
  log('Para sumarlo a un servidor, abrí este link:\n' + invitacion);
  for (const g of c.guilds.cache.values()) await registrarComandos(g);
});

client.on(Events.GuildCreate, g => {
  log(`Me sumaron a "${g.name}".`);
  registrarComandos(g);
});

client.on(Events.VoiceStateUpdate, (_antes, ahora) => {
  const cola = colas.get(ahora.guild.id);
  if (!cola || cola.cerrada) return;
  if (ahora.id === client.user.id && ahora.channelId) cola.canalVozId = ahora.channelId;
  revisarSiQuedoSolo(cola, ahora.guild);
});

client.on(Events.InteractionCreate, async i => {
  if (!i.inGuild()) return;
  if (i.isAutocomplete()) return autocompletar(i).catch(e => log('Error en el autocompletado:', e.message));
  let nombreAccion;
  let accion;
  if (i.isButton() && i.customId.startsWith('musica:')) {
    nombreAccion = `el botón ${i.customId}`;
    accion = botonTocado;
  } else if (i.isChatInputCommand() && ACCIONES[i.commandName]) {
    nombreAccion = `/${i.commandName}`;
    accion = ACCIONES[i.commandName];
  } else {
    return;
  }
  try {
    await accion(i);
  } catch (e) {
    if (e?.code === 10062) {
      // Discord da 3 segundos para contestar. Si el bot tardó más, ya no se le puede responder.
      const tarde = ((Date.now() - i.createdTimestamp) / 1000).toFixed(1);
      log(`${nombreAccion} de ${i.user.username}: Discord lo dio por vencido (el bot contestó a los ${tarde} s; el límite es 3).`
        + ' Pasa cuando la PC está sin memoria libre (por ejemplo, con un juego abierto). Hay que volver a pedirlo.');
      return;
    }
    log(`Error en ${nombreAccion}:`, e);
    const texto = 'Algo falló. Probá de nuevo.';
    if (i.deferred || i.replied) await i.followUp({ content: texto, flags: MessageFlags.Ephemeral }).catch(() => {});
    else await soloVos(i, texto).catch(() => {});
  }
});

process.on('unhandledRejection', e => log('Error sin atrapar:', e));

function apagar() {
  log('Apagando…');
  for (const cola of [...colas.values()]) cerrar(cola);
  client.destroy().finally(() => process.exit(0));
}
process.on('SIGINT', apagar);
process.on('SIGTERM', apagar);

client.login(TOKEN).catch(e => {
  log('No pude conectarme a Discord:', e.message, '¿El token está bien?');
  process.exit(1);
});
