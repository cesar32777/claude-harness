// Regla global de contexto. La primera autocompactación pasa siempre. Después, al llegar al tope:
//  - con agentes trabajando (subagentes Agent, Neon) la sesión se compacta y sigue, las veces que haga falta;
//  - sin agentes, escribe su handoff y sigue en limpio. Los comandos de Shell, Monitor y servidores no frenan el relevo: /clear los deja vivos.
// En Herdr (HC_TERMINAL_ID) el /clear y el "sigue" los teclea un proceso aparte lanzado en Stop (modo --herdr-clear); si falla dos veces, avisa.
// En la app el handoff viaja como prompt de una sesión nueva (start_session); si no se puede, archivo y /clear a mano.
// Todo es por sesión: handoff en <raíz>/docs/handoffs/sesiones/<fecha>-<sesión>.md (fuera de git), estado y pendiente en ~/.claude/harness/.
// Variables: HARNESS_WINDOW, HARNESS_HANDOFF_AT, HARNESS_OFF=1; solo pruebas: HARNESS_HC (reemplaza a hc), HARNESS_CLEAR_WAIT_MS, HARNESS_AVISO.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import {
  extraerTranscript,
  recolectarTrabajoVivo,
  agentesVivos,
  formatearContextoRelevo,
  tipoLabel,
  activo,
  esIdShell,
  esHijaAgente,
  hcAsync,
} from '../lib/trabajo-vivo.mjs';

const DIR = path.join(os.homedir(), '.claude', 'harness');
const LOG = path.join(DIR, 'compacta.log');
const log = m => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
const out = o => process.stdout.write(JSON.stringify(o));
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2)); };
const statePath = sid => path.join(DIR, 'state', `${sid}.json`);
const pendPath = sid => path.join(DIR, 'pending', `${sid}.json`);
const mismaRuta = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
// Carpeta raíz de la sesión. j.cwd en PostToolUse es la carpeta actual del shell (cambia con cada cd), y SessionStart
// busca el pendiente por la raíz: hay que usar la misma. Orden: CLAUDE_PROJECT_DIR, primer "cwd" del transcript, j.cwd.
function raiz(j) {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  try {
    const fd = fs.openSync(j.transcript_path, 'r'); const buf = Buffer.alloc(1 << 20);
    const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
    const m = buf.subarray(0, n).toString('utf8').match(/"cwd":("(?:[^"\\]|\\.)*")/);
    if (m) return JSON.parse(m[1]);
  } catch {}
  return j.cwd;
}

const tokens = v => { const m = String(v ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/); if (!m) return null;
  return Math.round(+m[1] * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1)); };
const WINDOW = Math.max(100000, tokens(process.env.HARNESS_WINDOW) ?? tokens(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ?? 200000);
const HANDOFF_AT = tokens(process.env.HARNESS_HANDOFF_AT) ?? WINDOW;   // tope = la ventana (250k con CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000)
const vivos = j => agentesVivos({ transcriptPath: j.transcript_path, terminal: process.env.HC_TERMINAL_ID || null });
const lista = xs => xs.map(x => `${tipoLabel(x.kind)} ${x.id}${x.output ? ` -> ${x.output}` : ''}`).join('; ');

// Handoff propio de la sesión. Se excluye en .git/info/exclude: es local y no toca el .gitignore del proyecto.
const SESIONES = 'docs/handoffs/sesiones';
function rutaHandoff(root, sid) {
  const d = new Date(), dos = n => String(n).padStart(2, '0');
  const dir = path.join(root, ...SESIONES.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  try {
    const ex = path.resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString().trim());
    const regla = `**/${SESIONES}/`; let txt = ''; try { txt = fs.readFileSync(ex, 'utf8'); } catch {}
    if (!txt.split(/\r?\n/).includes(regla)) { fs.mkdirSync(path.dirname(ex), { recursive: true }); fs.appendFileSync(ex, `${txt && !txt.endsWith('\n') ? '\n' : ''}${regla}\n`); }
  } catch {}                                                  // no es un repo git
  return path.join(dir, `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}-${sid.slice(0, 8)}.md`);
}

// Olvida un relevo pedido: la sesión se va a compactar o tiene agentes trabajando, y ese handoff quedaría viejo.
function cancelarRelevo(st, sid) {
  for (const k of ['requestedAt', 'requestedCtx', 'firstRequestedAt', 'herdrClearAt', 'recordadoAt']) delete st[k];
  st.relevoCancelado = true; fs.rmSync(pendPath(sid), { force: true });
}

// De qué sesión viene un /clear: Claude Code lo anota al inicio del transcript nuevo ({"type":"derived-from"…}).
function vieneDe(transcript) {
  try {
    const fd = fs.openSync(transcript, 'r'); const buf = Buffer.alloc(64 << 10);
    const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
    for (const l of buf.subarray(0, n).toString('utf8').split('\n').slice(0, 20)) {
      let d; try { d = JSON.parse(l); } catch { continue; }
      if (d?.type === 'derived-from') return { vacio: false, ids: (d.sessions ?? []).filter(x => x.via === 'clear').map(x => x.id) };
    }
    return { vacio: n === 0, ids: null };
  } catch { return { vacio: true, ids: null }; }
}

// Handoffs pendientes que le tocan a esta sesión: el de la sesión de la que viene; si no se sabe, el de su terminal de Herdr;
// fuera de Herdr, los de su carpeta (si hay varios, el usuario elige).
function pendientesPara(j, ids) {
  let todos = []; try { todos = fs.readdirSync(path.join(DIR, 'pending')).filter(n => n.endsWith('.json')); } catch { return []; }
  const raizJ = process.env.CLAUDE_PROJECT_DIR ?? j.cwd, term = process.env.HC_TERMINAL_ID || null;
  const ps = todos.map(n => { const file = path.join(DIR, 'pending', n); return { ...readJson(file, {}), file }; })
    .filter(p => { if (Date.now() - (p.at ?? 0) <= 24 * 3600e3) return true; fs.rmSync(p.file, { force: true }); return false; })   // vencidos
    .filter(p => p.from && p.cwd && p.from !== j.session_id && fs.existsSync(p.handoff)).sort((a, b) => b.at - a.at);
  if (ids) return ps.filter(p => ids.includes(p.from)).slice(0, 1);
  const aqui = ps.filter(p => mismaRuta(p.cwd, raizJ) && (p.terminal ?? null) === term);
  return term ? aqui.slice(0, 1) : aqui;
}

// Lee solo lo nuevo del transcript desde la última vez: cuenta compactaciones y toma el último uso de contexto.
function scan(j) {
  const stPath = statePath(j.session_id);
  const st = { offset: 0, compactions: 0, ctx: 0, ...readJson(stPath, {}) };
  let size = 0; try { size = fs.statSync(j.transcript_path).size; } catch { return { st, stPath }; }
  if (size < st.offset) Object.assign(st, { offset: 0, compactions: 0, ctx: 0 });
  if (size > st.offset) {
    const fd = fs.openSync(j.transcript_path, 'r'); const buf = Buffer.alloc(size - st.offset);
    fs.readSync(fd, buf, 0, buf.length, st.offset); fs.closeSync(fd);
    const end = buf.lastIndexOf(10);                          // solo líneas completas
    if (end >= 0) {
      for (const l of buf.subarray(0, end).toString('utf8').split('\n')) {
        if (!l) continue; let o; try { o = JSON.parse(l); } catch { continue; }
        if (o.type === 'system' && o.subtype === 'compact_boundary') { st.compactions++; st.ctx = o.compactMetadata?.postTokens ?? 0; }
        const u = o.message?.usage;
        if (o.type === 'assistant' && u && !o.isSidechain) st.ctx = (u.input_tokens||0) + (u.cache_read_input_tokens||0) + (u.cache_creation_input_tokens||0);
      }
      st.offset += end + 1;
    }
  }
  return { st, stPath };
}

function instrucciones(j, st) {
  const cab = `REGLA DE CONTEXTO: esta sesión va en ${st.ctx} tokens (tope ${st.handoffAt ?? HANDOFF_AT}) y no tiene agentes trabajando: toca seguir en limpio desde un handoff.
1. Deja la tarea en un punto estable: no empieces pasos nuevos ni lances subagentes o agentes Neon. No hagas commit si las reglas del workspace piden confirmación.
   Comandos en segundo plano (Shell, Monitor, servidores): no los esperes ni los detengas si aún sirven; siguen corriendo. Anota en el handoff qué son, su puerto y dónde dejan su salida. Detén con TaskStop solo lo que ya no haga falta. Si programaste revisiones (CronCreate, ScheduleWakeup), bórralas con CronDelete: el plugin le pasa a la sesión limpia los datos para recrearlas.
2. Redacta el handoff con: objetivo y pedido original del usuario (literal si es corto), restricciones y reglas que aplican, qué está hecho y verificado, qué falta en orden, archivos tocados, decisiones tomadas y pendientes de respuesta del usuario.
`;
  // Modo auto: el clasificador rechazó start_session y clear_session en todas las sesiones de la app (26–27 nov), y también
  // con start_session en permissions.allow (prueba 4-dic). Directo a archivo + /clear.
  if (j.permission_mode === 'auto') return cab + `3. Escribe el handoff en ${st.handoff} (es el de esta sesión; no uses HANDOFF.md en la raíz). No llames a start_session ni a clear_session: en modo auto se rechazan. ${process.env.HC_TERMINAL_ID
    ? `Termina el turno diciendo que Herdr limpiará el chat y retomará solo; no le pidas nada al usuario.`
    : `Termina el turno pidiendo al usuario: "Escribe /clear y luego 'sigue' para seguir desde el handoff".`} La sesión limpia recibe el handoff automáticamente.`;
  return cab + `3. App de escritorio (tienes mcp__ccd_session__start_session; si está diferida, cárgala con ToolSearch): el usuario pidió que la sesión siga sola, así que llámala con initiation "user_asked", context "fresh", use_worktree false, title "Continúa: <tarea>", prompt = el handoff completo terminado en "Retoma desde los siguientes pasos.", y background = objetivo y restricciones en 2–3 frases. Esa sesión arranca trabajando sola. Escribe una línea que la enlace y termina el turno. No archives esta sesión (la app pide confirmación y archivaría también la nueva si ya terminó), no escribas archivo ni limpies este chat.
4. Si la app la rechaza porque este turno lo abrió un aviso automático ("Start sessions only on the user's own words"): escribe el handoff en ${st.handoff} y vuelve a llamar start_session igual pero con initiation "own_initiative" (queda como tarjeta que el usuario arranca con un clic). Termina el turno diciendo que la sesión nueva quedó propuesta.
5. Si no tienes start_session o te la rechazan por otra causa: escribe el handoff en ${st.handoff} (es el de esta sesión; no uses HANDOFF.md en la raíz). Si tienes mcp__ccd_session_mgmt__clear_session, llámala con session_id "self" y termina el turno diciendo que, tras el clear, el usuario escriba "sigue" para retomar. ${process.env.HC_TERMINAL_ID
    ? `Si no la tienes, termina el turno diciendo que Herdr limpiará el chat y retomará solo; no le pidas nada al usuario.`
    : `Si no la tienes, pide al usuario: "Escribe /clear y luego 'sigue' para seguir desde el handoff".`} La sesión limpia recibe el handoff automáticamente.`;
}

// Aviso visible de Windows (se queda en pantalla hasta cerrarlo). HARNESS_AVISO: archivo donde anotarlo en vez de mostrarlo (pruebas).
function avisar(texto) {
  log(`AVISO: ${texto}`);
  if (process.env.HARNESS_AVISO) { try { fs.appendFileSync(process.env.HARNESS_AVISO, texto + '\n'); } catch {} return; }
  if (process.platform !== 'win32') return;
  const x = texto.replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`);
  const xml = `<toast scenario="reminder"><visual><binding template="ToastGeneric"><text>Harness: el relevo necesita tu ayuda</text><text>${x}</text></binding></visual><actions><action content="Cerrar" arguments="dismiss" activationType="system"/></actions></toast>`;
  const ps = `[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];[void][Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime];$x=New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml('${xml}');[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { timeout: 20000, windowsHide: true, stdio: 'ignore' }); }
  catch (e) { log(`aviso de Windows falló: ${String(e?.message).split('\n')[0]}`); }
}

// Modo --herdr-clear <terminal> <sesión>: proceso suelto que espera a que el turno termine, teclea /clear,
// espera a que SessionStart(clear) consuma el pendiente y teclea "sigue". No lee stdin; nunca lanza.
const espera = ms => new Promise(r => setTimeout(r, ms));
async function herdrClear(t, sid) {
  const L = m => log(`herdr-clear ${t} ${sid.slice(0, 8)}: ${m}`);
  const pPath = pendPath(sid), consumido = () => !fs.existsSync(pPath);
  // hc send espera hasta 60 s si hay un borrador escrito (draft_wait): cortarlo antes lo daría por fallido.
  const envia = txt => hcAsync(['send', t, txt], 75000);
  const hasta = async (f, ms) => { for (const fin = Date.now() + ms; Date.now() < fin; await espera(500)) if (f()) return true; return f(); };
  // Un solo watcher por terminal: el más nuevo escribe su pid y los anteriores se retiran al verlo (si no, varios teclean /clear).
  const lock = path.join(DIR, 'herdr-clear', `${t}.pid`);
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, String(process.pid)); } catch {}
  const relevado = () => { try { return fs.readFileSync(lock, 'utf8').trim() !== String(process.pid); } catch { return false; } };
  // Espera 3 s seguidos libre. Herdr sigue diciendo "working" con el turno terminado si queda un Shell corriendo: en ese caso vale
  // lo que anotaron los hooks (Stop cierra el turno; UserPromptSubmit y PostToolUse lo abren). Un agente vivo sí se espera.
  const libre = async () => {
    for (let seguidas = 0, motivo = ''; seguidas < 3; await espera(1000)) {
      if (relevado()) return L('otro watcher tomó esta terminal; este se retira');
      if (consumido()) return L('el pendiente ya se consumió o se canceló; no se teclea nada');
      let o = null; try { o = JSON.parse(await hcAsync(['get', t, '--json'])); } catch {}
      if (o && o.state !== 'live') return L(`terminal ${o.state}; no se limpia`);
      let hijas = []; try { hijas = JSON.parse(await hcAsync(['ls', '--json'])).terminals.filter(x => x.parent === t && esHijaAgente(x)); } catch {}
      const recs = Object.entries(o?.records ?? {}).filter(([, r]) => activo(r)), agentes = recs.filter(([id]) => !esIdShell(id));
      const est = o?.status?.state;
      const quieta = ['idle', 'done'].includes(est) || (est === 'working' && recs.length > 0 && readJson(statePath(sid), {}).turno === 'cerrado');
      const m = !quieta ? `status ${est}`                       // blocked = pidiendo permiso: no teclear
        : agentes.length ? `${agentes.length} agentes activos` : hijas.length ? `agentes en terminales hijas ${hijas.map(x => x.address).join(',')}` : '';
      if (m && m !== motivo) L(`espera: ${m}`);
      motivo = m; seguidas = m ? 0 : seguidas + 1;
    }
    return !relevado();
  };
  const clearWaitMs = Math.max(2000, Number(process.env.HARNESS_CLEAR_WAIT_MS) || 90e3);
  try {
    for (let i = 1; i <= 2 && !consumido(); i++) {
      if (!await libre()) {
        if (i > 1 && consumido() && !relevado()) break;         // el /clear anterior llegó tarde: falta el "sigue"
        return;
      }
      const r = await envia('/clear');
      L(r === null ? `falló send /clear (intento ${i})` : `/clear enviado (intento ${i}) ${r.trim().slice(0, 80)}`);
      if (!await hasta(consumido, clearWaitMs)) L(`el pendiente no se consumió tras ${Math.round(clearWaitMs / 1000)} s`);
    }
    if (!consumido()) return avisar(`No pude limpiar la sesión de la terminal ${t}. Ve a esa pestaña y escribe /clear y luego "sigue"; el handoff ya está escrito.`);
    // La sesión limpia abre turno al recibir "sigue" (o si el usuario ya escribió algo): si no lo abre, se reintenta una vez.
    const nueva = readJson(statePath(sid), {}).limpiadaA;
    const arranco = () => !!nueva && !!readJson(statePath(nueva), {}).conMensaje;
    if (!nueva) return L('relevo cancelado: no se manda sigue');
    for (let i = 1; i <= 2 && !arranco(); i++) {
      await espera(500);
      L((await envia('sigue')) === null ? `falló send sigue (intento ${i})` : `sigue enviado (intento ${i})`);
      await hasta(arranco, Math.min(clearWaitMs, 30e3));
    }
    if (!arranco()) avisar(`La sesión de la terminal ${t} se limpió, pero no retomó sola. Ve a esa pestaña y escribe "sigue".`);
  } catch (e) { L(`error ${e?.message}`); avisar(`El relevo de la terminal ${t} falló. Ve a esa pestaña y escribe /clear y luego "sigue".`); }
  finally { if (!relevado()) fs.rmSync(lock, { force: true }); }
}

if (process.argv[2] === '--herdr-clear') herdrClear(process.argv[3], process.argv[4]);
else { let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
  if (process.env.HARNESS_OFF === '1') return;
  let j; try { j = JSON.parse(s); } catch { return; }
  const ev = j.hook_event_name;

  if (ev === 'UserPromptSubmit' && j.session_id && !j.agent_id) {
    const file = statePath(j.session_id), stU = readJson(file, {});
    // App: tras start_session la sesión vieja ya no trabaja; se bloquean los avisos automáticos que la reanudarían.
    const aviso = /^\s*<(system-reminder|task-notification)\b/.test(String(j.prompt ?? ''));
    if (aviso && /^local_/.test(stU.relevo ?? '')) {
      log(`UserPromptSubmit ${j.session_id.slice(0, 8)} bloquea aviso tras relevo a ${stU.relevo}: ${j.prompt.replace(/\s+/g, ' ').slice(0, 80)}`);
      return out({ decision: 'block', reason: 'harness: esta sesión ya pasó el trabajo a la sesión nueva; su aviso no se procesa aquí.' });
    }
    // Lo lee --herdr-clear: no teclea a mitad de un turno, y un aviso automático no cuenta como que la sesión limpia retomó.
    writeJson(file, { ...stU, turno: 'abierto', ...(aviso ? {} : { conMensaje: true }) });
  }

  if (ev === 'SessionStart' && j.source === 'compact') {       // tras compactar: qué sigue vivo y si se canceló un relevo
    if (!j.session_id || j.agent_id) return;
    const file = statePath(j.session_id), stC = readJson(file, {}), ag = vivos(j);
    const partes = [];
    if (stC.relevoCancelado) { delete stC.relevoCancelado; writeJson(file, stC); partes.push('El relevo que se había pedido quedó cancelado: no va a haber /clear. Sigue trabajando en esta sesión.'); }
    if (ag.length) partes.push(formatearContextoRelevo({ from: j.session_id, tasks: ag,
      aviso: 'La sesión se compactó y sigue siendo la misma. Estos agentes siguen trabajando para ti y su resultado te llega aquí; no los relances:' }));
    if (partes.length) out({ hookSpecificOutput: { hookEventName: ev, additionalContext: partes.join('\n\n') } });
    return;
  }

  if (ev === 'SessionStart' || ev === 'UserPromptSubmit') {   // entrega el handoff pendiente a la sesión que sigue
    if (!j.session_id || j.agent_id) return;
    const { vacio, ids } = vieneDe(j.transcript_path), clear = ev === 'SessionStart' && j.source === 'clear';
    // CLI: /clear llega como SessionStart "clear". App: abre una sesión nueva (SessionStart "startup") cuyo transcript no existe en
    // disco hasta que termina el UserPromptSubmit del primer mensaje (prueba 4-dic): ahí basta con que el mensaje sea "sigue".
    // En los mensajes siguientes ya está la línea derived-from y decide.
    if (!clear && !ids?.length && !(ev === 'UserPromptSubmit' && vacio && /^\s*(sigue|contin[uú]a)\b/i.test(j.prompt ?? ''))) return;
    const ps = pendientesPara(j, ids);
    if (!ps.length) return;
    if (ps.length > 1) {                                      // fuera de Herdr, varias sesiones de la carpeta esperan: no se adivina
      log(`${ev}(${j.source ?? ''}) ${j.session_id.slice(0, 8)} varios pendientes: ${ps.map(p => p.from.slice(0, 8)).join(',')}`);
      return out({ hookSpecificOutput: { hookEventName: ev, additionalContext: `Hay ${ps.length} sesiones de esta carpeta esperando seguir en limpio. Antes de trabajar, pregunta al usuario cuál continúa aquí y lee solo ese handoff:\n${ps.map(p => `- ${p.handoff} (sesión ${p.from.slice(0, 8)}, ${new Date(p.at).toLocaleString('es-MX')})`).join('\n')}` } });
    }
    const p = ps[0], texto = fs.readFileSync(p.handoff, 'utf8');
    writeJson(statePath(p.from), { ...readJson(statePath(p.from), {}), limpiadaA: j.session_id });   // antes de soltar el pendiente: lo lee --herdr-clear
    fs.rmSync(p.file, { force: true }); log(`${ev}(${j.source ?? ''}) ${j.session_id.slice(0, 8)} <- handoff ${p.handoff}`);

    const vivo = p.transcript
      ? recolectarTrabajoVivo({ transcriptPath: p.transcript, terminal: process.env.HC_TERMINAL_ID || null, ignorarCronDeleteDesde: p.requestedAt ?? null })
      : { tasks: [], hcChildren: [], crons: [], wakeups: [] };
    log(`${ev} ${j.session_id.slice(0, 8)} trabajo vivo: tasks=${vivo.tasks.length} hc=${vivo.hcChildren.length} crons=${vivo.crons.length}`);
    const extra = formatearContextoRelevo({ ...vivo, from: p.from,
      aviso: `### ${vivo.tasks.length} tareas en segundo plano sin terminar\nEn la CLI siguen corriendo y su aviso de fin te llega aquí; en la app quizá no. Antes de depender de una, revisa su salida:` });
    const ctx = `Esta sesión continúa el trabajo de una sesión anterior que se limpió por la regla de contexto. Su handoff (${p.handoff}):\n\n${texto.slice(0, 9000)}${texto.length > 9000 ? `\n\n[recortado: lee el archivo completo]` : ''}${extra ? `\n\n${extra}` : ''}\n\nRetoma desde los siguientes pasos del handoff.`;
    return out({ hookSpecificOutput: ev === 'SessionStart'
      ? { hookEventName: ev, additionalContext: ctx, initialUserMessage: 'Sigue desde el handoff de la sesión anterior.' }   // documentado solo para -p
      : { hookEventName: ev, additionalContext: ctx } });
  }

  if (j.agent_id || !j.session_id || !j.transcript_path) return; // subagentes: no aplica

  if (ev === 'PreToolUse') {   // matcher start_session: el plugin da el permiso, solo para el handoff que pidió
    if (j.permission_mode === 'auto') return;                  // en modo auto decide el clasificador, no este hook
    const s = readJson(statePath(j.session_id), {});
    const ok = j.tool_name === 'mcp__ccd_session__start_session' && !!s.requestedAt;
    // Tareas de fondo vivas: no se espera (en la app el aviso abriría un turno automático, donde start_session se rechaza, y
    // esperar dentro del turno se colgó en la prueba del 4-dic). La sesión nueva recibe la lista con la ruta de cada salida.
    const vivo = ok && j.tool_input?.prompt
      ? extraerTranscript(j.transcript_path, { ignorarCronDeleteDesde: s.firstRequestedAt ?? s.requestedAt ?? null })
      : { tasks: [], crons: [], wakeups: [] };
    const pend = vivo.tasks;
    const extraTasks = pend.length ? `\n\n[harness] La sesión anterior dejó ${pend.length} tareas en segundo plano corriendo; su aviso de fin le llega a ella, no a ti. Revisa su salida antes de depender de ellas: ${lista(pend)}.` : '';
    const extraCrons = (vivo.crons.length || vivo.wakeups.length)
      ? '\n\n' + formatearContextoRelevo({ from: j.session_id, crons: vivo.crons, wakeups: vivo.wakeups })
      : '';
    const extra = extraTasks + extraCrons;
    if (pend.length || vivo.crons.length) log(`PreToolUse start_session ${j.session_id.slice(0, 8)} agrega al prompt tasks=${pend.length} crons=${vivo.crons.length}`);
    log(`PreToolUse ${j.tool_name.replace('mcp__ccd_', '')} ${j.session_id.slice(0, 8)} modo=${j.permission_mode} permitido=${ok}`);
    if (ok) return out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow',
      permissionDecisionReason: 'harness: handoff pedido por la regla de contexto',
      ...(extra ? { updatedInput: { ...j.tool_input, prompt: j.tool_input.prompt + extra } } : {}) } });
    return;
  }

  const { st, stPath } = scan(j);

  if (ev === 'PreCompact') {
    // Pasan las manuales, la primera automática y las siguientes mientras haya agentes trabajando.
    const ag = j.trigger === 'auto' && st.compactions >= 1 ? vivos(j) : [];
    if (j.trigger === 'auto' && st.compactions >= 1 && !ag.length) {
      writeJson(stPath, st); log(`PreCompact auto BLOQUEADA ${j.session_id.slice(0, 8)} compactions=${st.compactions} ctx=${st.ctx}`);
      return out({ decision: 'block', reason: 'Regla de contexto: ya hubo una compactación y no hay agentes trabajando; toca handoff y /clear.' });
    }
    if (st.requestedAt) cancelarRelevo(st, j.session_id);
    delete st.aplazado; writeJson(stPath, st);
    if (ag.length) log(`PreCompact auto PASA ${j.session_id.slice(0, 8)} compactions=${st.compactions} ctx=${st.ctx} agentes: ${lista(ag)}`);
    return;
  }

  if (ev === 'Stop') {
    const t = process.env.HC_TERMINAL_ID, fin = o => { writeJson(stPath, st); if (o) out(o); };
    st.turno = 'cerrado';
    if (!st.requestedAt || !st.handoff) return fin();
    const ag = vivos(j);
    if (ag.length) {                                           // lanzó agentes después de la petición: el relevo se vuelve a pedir cuando terminen
      cancelarRelevo(st, j.session_id); delete st.relevoCancelado;
      log(`Stop ${j.session_id.slice(0, 8)} cancela relevo, agentes: ${lista(ag)}`); return fin();
    }
    let mt = 0; try { mt = fs.statSync(st.handoff).mtimeMs; } catch {}
    // Vale un handoff posterior a la primera petición: la re-petición (+20k) puede llegar a ms de escribirlo (6-dic).
    if (mt <= (st.firstRequestedAt ?? st.requestedAt) || !fs.existsSync(pendPath(j.session_id))) {
      // Terminó el turno sin escribirlo: se le recuerda una vez por petición (en la app puede haberse ido por start_session).
      if (j.stop_hook_active || st.recordadoAt === st.requestedAt || st.startSessionAt >= st.requestedAt) return fin();
      st.recordadoAt = st.requestedAt; st.turno = 'abierto'; log(`Stop ${j.session_id.slice(0, 8)} sin handoff: se lo recuerdo`);
      return fin({ decision: 'block', reason: `Falta el handoff de esta sesión y sin él no puede seguir en limpio. Escríbelo ahora en ${st.handoff} (incluye las preguntas que tengas abiertas para el usuario) y termina el turno.` });
    }
    if (!t || st.herdrClearAt >= st.requestedAt) return fin();
    st.herdrClearAt = Date.now(); fin();                      // antes de lanzar: el proceso lee el turno de este archivo
    try {
      spawn(process.execPath, [fileURLToPath(import.meta.url), '--herdr-clear', t, j.session_id], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      log(`Stop ${j.session_id.slice(0, 8)} lanza herdr-clear ${t}`);
    } catch (e) { log(`Stop herdr-clear falló: ${e?.message}`); avisar(`No pude iniciar el relevo de la terminal ${t}. Ve a esa pestaña y escribe /clear y luego "sigue".`); }
    return;
  }

  if (ev === 'PostToolUse' && j.tool_name === 'mcp__ccd_session__start_session' && st.requestedAt && j.tool_input?.prompt) {
    // Auto-arranque en la app: el handoff viajó como prompt de la sesión nueva. Se archiva y se suelta el pendiente del /clear.
    const resp = JSON.stringify(j.tool_response ?? '').slice(0, 300);
    const ok = !/refus|rechaz|denied|error|not started|no se inici/i.test(resp);
    const arch = path.join(DIR, 'handoffs', `${new Date().toISOString().slice(0, 10)}-${j.session_id.slice(0, 8)}.md`);
    try { fs.mkdirSync(path.dirname(arch), { recursive: true }); fs.writeFileSync(arch, j.tool_input.prompt); } catch {}
    const relevo = resp.match(/session_id: (local_[\w-]+)/)?.[1];   // tarjeta own_initiative: sin session_id, el pendiente sigue
    st.startSessionAt = Date.now(); st.turno = 'abierto';
    if (ok && relevo) { fs.rmSync(pendPath(j.session_id), { force: true }); delete st.requestedAt; st.relevo = relevo; }   // para bloquear sus avisos en UserPromptSubmit
    log(`PostToolUse start_session ${j.session_id.slice(0, 8)} ok=${ok} -> ${arch} resp=${resp.replace(/\s+/g, ' ').slice(0, 120)}`);
    return writeJson(stPath, st);
  }

  if (ev === 'PostToolUse') {
    const tope = st.handoffAt ?? HANDOFF_AT;   // handoffAt en el estado: solo para pruebas
    st.turno = 'abierto';
    let pide = st.compactions >= 1 && st.ctx > tope && (!st.requestedCtx || st.ctx > st.requestedCtx + 20000);
    if (pide) {
      const ag = vivos(j);
      if (ag.length) {                                         // PreCompact dejará pasar la autocompactación
        pide = false;
        if (!st.aplazado) { st.aplazado = true; log(`PostToolUse ${j.session_id.slice(0, 8)} no pide handoff (ctx=${st.ctx}), agentes: ${lista(ag)}`); }
      }
    }
    if (pide) {
      st.root ??= raiz(j);
      st.handoff ??= rutaHandoff(st.root, j.session_id);
      delete st.aplazado; delete st.relevoCancelado;
      st.requestedCtx = st.ctx; st.requestedAt = Date.now(); st.firstRequestedAt ??= st.requestedAt;
      writeJson(pendPath(j.session_id), {
        handoff: st.handoff,
        from: j.session_id,
        cwd: st.root,
        at: Date.now(),
        requestedAt: st.firstRequestedAt,
        terminal: process.env.HC_TERMINAL_ID || null,
        transcript: j.transcript_path,
      });
      log(`PostToolUse pide handoff ${j.session_id.slice(0, 8)} compactions=${st.compactions} ctx=${st.ctx} tope=${tope}`);
    }
    writeJson(stPath, st);
    if (pide) return out({ decision: 'block', reason: instrucciones(j, st) });
  }
}); }
