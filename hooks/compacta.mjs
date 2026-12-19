// Regla global "una compactación": la sesión puede autocompactarse una vez. Después de esa,
// al acercarse al tope pide al modelo un handoff. En la app lo manda como prompt de una sesión nueva (start_session),
// que arranca sola; si no puede, lo escribe en archivo y limpia el chat (/clear) y la sesión limpia arranca con ese handoff. Eventos: PostToolUse, PreCompact, SessionStart, Stop.
// En Herdr (HC_TERMINAL_ID) el /clear y el "sigue" los teclea un proceso aparte lanzado en Stop (modo --herdr-clear).
// Estado por sesión en ~/.claude/harness/; el handoff se escribe en <raíz de la sesión>/HANDOFF.md y se archiva en ~/.claude/harness/handoffs/.
// Variables: HARNESS_WINDOW, HARNESS_HANDOFF_AT, HARNESS_OFF=1, HARNESS_HC (script node que reemplaza a hc; solo pruebas).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import {
  extraerTranscript,
  recolectarTrabajoVivo,
  escribirManifiesto,
  formatearContextoRelevo,
  hcSync,
  hcAsync,
} from '../lib/trabajo-vivo.mjs';

const DIR = path.join(os.homedir(), '.claude', 'harness');
const LOG = path.join(DIR, 'compacta.log');
const log = m => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
const out = o => process.stdout.write(JSON.stringify(o));
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2)); };
const cwdKey = cwd => crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 16);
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
const tipoLabel = k => k === 'subagent' ? 'subagente' : k === 'monitor' ? 'Monitor' : 'comando';

// Comprueba si contexto.mjs es dueño activo de esta sesión (evita colisión de doble handoff a 250k).
function contextoEsDueno(root, sessionId) {
  if (!root || !sessionId) return false;
  const f = path.join(root, '.claude', 'harness.local.json');
  try {
    const local = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
    return local.auto !== false && !local.halted && local.session === sessionId;
  } catch { return false; }
}

// Lee solo lo nuevo del transcript desde la última vez: cuenta compactaciones y toma el último uso de contexto.
function scan(j) {
  const stPath = path.join(DIR, 'state', `${j.session_id}.json`);
  const st = readJson(stPath, { offset: 0, compactions: 0, ctx: 0 });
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
  const cab = `REGLA DE CONTEXTO: esta sesión ya se compactó ${st.compactions} vez y va en ${st.ctx} tokens (tope ${st.handoffAt ?? HANDOFF_AT}). No se compacta otra vez: se continúa en limpio desde un handoff.
1. Deja la tarea en un punto estable (no empieces pasos nuevos). No hagas commit si las reglas del workspace piden confirmación.
   Trabajo en segundo plano: no lo esperes. Detén con TaskStop lo que ya no haga falta (Monitor, servidores de desarrollo: anota cómo relanzarlos) y pon en el handoff qué sigue corriendo y dónde deja su salida; el plugin le pasa a la sesión nueva la lista de tareas vivas con la ruta de su archivo de salida.${process.env.HC_TERMINAL_ID ? ' Si lanzaste agentes en terminales hijas de Herdr (hc run --bg), el /clear automático espera a que terminen.' : ''} Si programaste revisiones (CronCreate, ScheduleWakeup), bórralas con CronDelete (el plugin las guarda en el manifiesto para que la sesión nueva las recree exactas).
2. Redacta el handoff con: objetivo y pedido original del usuario (literal si es corto), restricciones y reglas que aplican, qué está hecho y verificado, qué falta en orden, archivos tocados, decisiones tomadas y pendientes de respuesta del usuario.
`;
  // Modo auto: el clasificador rechazó start_session y clear_session en todas las sesiones de la app (26–27 nov), y también
  // con start_session en permissions.allow (prueba 4-dic). Directo a archivo + /clear.
  if (j.permission_mode === 'auto') return cab + `3. Escribe el handoff en ${st.handoff}. No llames a start_session ni a clear_session: en modo auto se rechazan. ${process.env.HC_TERMINAL_ID
    ? `Termina el turno diciendo que Herdr limpiará el chat y retomará solo; no le pidas nada al usuario.`
    : `Termina el turno pidiendo al usuario: "Escribe /clear y luego 'sigue' para seguir desde el handoff".`} La sesión limpia recibe el handoff automáticamente.`;
  return cab + `3. App de escritorio (tienes mcp__ccd_session__start_session; si está diferida, cárgala con ToolSearch): el usuario pidió que la sesión siga sola, así que llámala con initiation "user_asked", context "fresh", use_worktree false, title "Continúa: <tarea>", prompt = el handoff completo terminado en "Retoma desde los siguientes pasos.", y background = objetivo y restricciones en 2–3 frases. Esa sesión arranca trabajando sola. Escribe una línea que la enlace y termina el turno. No archives esta sesión (la app pide confirmación y archivaría también la nueva si ya terminó), no escribas archivo ni limpies este chat.
4. Si la app la rechaza porque este turno lo abrió un aviso automático ("Start sessions only on the user's own words"): escribe el handoff en ${st.handoff} y vuelve a llamar start_session igual pero con initiation "own_initiative" (queda como tarjeta que el usuario arranca con un clic). Termina el turno diciendo que la sesión nueva quedó propuesta.
5. Si no tienes start_session o te la rechazan por otra causa: escribe el handoff en ${st.handoff}. Si tienes mcp__ccd_session_mgmt__clear_session, llámala con session_id "self" y termina el turno diciendo que, tras el clear, el usuario escriba "sigue" para retomar. ${process.env.HC_TERMINAL_ID
    ? `Si no la tienes, termina el turno diciendo que Herdr limpiará el chat y retomará solo; no le pidas nada al usuario.`
    : `Si no la tienes, pide al usuario: "Escribe /clear y luego 'sigue' para seguir desde el handoff".`} La sesión limpia recibe el handoff automáticamente.`;
}

// Modo --herdr-clear <terminal> <pendiente>: proceso suelto que espera a que Claude quede libre, teclea /clear,
// espera a que SessionStart(clear) consuma el pendiente y teclea "sigue". No lee stdin; nunca lanza.
const hc = (...a) => hcAsync(a, 15000);
const espera = ms => new Promise(r => setTimeout(r, ms));
async function herdrClear(t, pPath) {
  const L = m => log(`herdr-clear ${t}: ${m}`);
  // Un solo watcher por terminal: el más nuevo escribe su pid y los anteriores se retiran al verlo (si no, varios teclean /clear).
  const lock = path.join(DIR, 'herdr-clear', `${t}.pid`);
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, String(process.pid)); } catch {}
  const relevado = () => { try { return fs.readFileSync(lock, 'utf8').trim() !== String(process.pid); } catch { return false; } };
  try {
    // Herdr reporta "working" mientras haya subagentes o tareas de fondo pendientes, aunque el turno ya terminó;
    // al acabar, el agente retoma un turno más. Sin tope de tiempo: espera lo que haga falta y pide 3 s seguidos libre.
    // Libre de verdad = status idle/done, ningún record (subagente, Bash/Monitor de fondo) working/blocked y ninguna terminal
    // hija viva (agentes Neon de `hc run --bg`: no ponen al padre en working). Informe 4-dic: hc get --json y hc ls --json.
    let seguidas = 0, motivo = '';
    for (; seguidas < 3; await espera(1000)) {
      if (relevado()) return L('otro watcher tomó esta terminal; este se retira');
      if (!fs.existsSync(pPath)) return L('el pendiente ya se consumió (¿/clear a mano?); no se teclea nada');
      let o = null; try { o = JSON.parse(await hc('get', t, '--json')); } catch {}
      if (o && o.state !== 'live') return L(`terminal ${o.state}; no se limpia`);
      let hijas = []; try { hijas = JSON.parse(await hc('ls', '--json')).terminals.filter(x => x.parent === t && x.state === 'live'); } catch {}
      const recs = Object.values(o?.records ?? {}).filter(r => ['working', 'blocked'].includes(r?.state));
      const m = !['idle', 'done'].includes(o?.status?.state) ? `status ${o?.status?.state}`   // blocked = pidiendo permiso: no teclear
        : recs.length ? `${recs.length} records activos` : hijas.length ? `hijas vivas ${hijas.map(x => x.address).join(',')}` : '';
      if (m && m !== motivo) L(`espera: ${m}`);
      motivo = m; seguidas = m ? 0 : seguidas + 1;
    }
    if (relevado()) return L('otro watcher tomó esta terminal; este se retira');
    if ((await hc('send', t, '/clear')) === null) return L('falló send /clear');
    L('/clear enviado');
    const clearWaitMs = Math.max(5000, Number(process.env.HARNESS_CLEAR_WAIT_MS) || 90e3); // > draft_wait=60s por defecto de hc
    let ok = false;
    for (const fin = Date.now() + clearWaitMs; Date.now() < fin; await espera(500)) if (!fs.existsSync(pPath)) { ok = true; break; }
    if (!ok) return L(`el pendiente no se consumió tras ${Math.round(clearWaitMs / 1000)} s; no se manda sigue`);
    await espera(500);
    L((await hc('send', t, 'sigue')) === null ? 'falló send sigue' : 'sigue enviado');
  } catch (e) { L(`error ${e?.message}`); }
  finally { if (!relevado()) fs.rmSync(lock, { force: true }); }
}

if (process.argv[2] === '--herdr-clear') herdrClear(process.argv[3], process.argv[4]);
else { let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
  if (process.env.HARNESS_OFF === '1') return;
  let j; try { j = JSON.parse(s); } catch { return; }
  const ev = j.hook_event_name;

  if (ev === 'UserPromptSubmit' && j.session_id) {   // sesión vieja tras start_session o tab.new: bloquea avisos automáticos y reenvía si aplica
    const stOld = readJson(path.join(DIR, 'state', `${j.session_id}.json`), {});
    const relevo = stOld.relevo;
    const promptTxt = String(j.prompt ?? '');
    // Cualquier aviso automático (sesión nueva, subagente o tarea de fondo que haya quedado): la vieja ya no trabaja.
    if (relevo && /^\s*<(system-reminder|task-notification)\b/.test(promptTxt)) {
      if (stOld.relevoTerminal && promptTxt.includes('<task-notification>')) {
        const tid = promptTxt.match(/<task-id>([\w-]+)<\/task-id>/)?.[1];
        const status = promptTxt.match(/<status>(\w+)<\/status>/)?.[1] ?? 'done';
        const summary = promptTxt.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 140) ?? '';
        let yaAvisado = false;
        let m = stOld.relevoManifest ? readJson(stOld.relevoManifest, null) : null;
        if (m && tid) {
          const hit = (m.tasks ?? []).find(x => x.id === tid);
          if (hit?.notifiedAt) yaAvisado = true;
          else if (hit) { hit.state = 'done'; hit.notifiedAt = Date.now(); try { writeJson(stOld.relevoManifest, m); } catch {} }
        }
        if (!yaAvisado) {
          const src = process.env.HC_TERMINAL_ID ? ` ${process.env.HC_TERMINAL_ID}` : '';
          const msg = `[harness relevo${src}] Aviso tarea ${tid ?? '?'} (${status})${summary ? `: ${summary}` : ''}`;
          hcSync(['send', stOld.relevoTerminal, msg], 5000);
          log(`UserPromptSubmit ${j.session_id.slice(0, 8)} reenvía aviso ${tid ?? '?'} -> ${stOld.relevoTerminal}`);
        }
      }
      log(`UserPromptSubmit ${j.session_id.slice(0, 8)} bloquea aviso tras relevo a ${relevo}: ${promptTxt.replace(/\s+/g, ' ').slice(0, 80)}`);
      return out({ decision: 'block', reason: 'harness: esta sesión ya pasó el trabajo a la sesión nueva; su aviso no se procesa aquí.' });
    }
  }

  if (ev === 'SessionStart' || ev === 'UserPromptSubmit') {   // inyecta el handoff pendiente de esta carpeta
    const pPath = path.join(DIR, 'pending', `${cwdKey(ev === 'SessionStart' ? j.cwd : (process.env.CLAUDE_PROJECT_DIR ?? j.cwd))}.json`);
    const p = readJson(pPath, null);
    if (!p || Date.now() - p.at > 24 * 3600e3 || !fs.existsSync(p.handoff)) return;
    // CLI /clear llega como SessionStart source "clear". La app limpia abriendo una sesión nueva (source "startup") cuyo transcript
    // empieza con {"type":"derived-from", sessions:[{id:<sesión anterior>, via:"clear"}]}: solo esa hereda el handoff.
    // En la app el transcript no existe en disco ni en SessionStart ni durante el UserPromptSubmit del primer mensaje: se escribe
    // cuando el hook termina (prueba 4-dic: bytes=no-existe). Primer mensaje: basta con que sea "sigue" (lo que pide el handoff)
    // en una sesión distinta a la que lo escribió. Mensajes siguientes: la línea derived-from ya está y decide.
    if (!(ev === 'SessionStart' && j.source === 'clear')) {
      let first = ''; try { first = fs.readFileSync(j.transcript_path, 'utf8').split('\n', 1)[0]; } catch {}
      let d = null; try { d = JSON.parse(first); } catch {}
      const deClear = (d?.type === 'derived-from' && d.sessions?.some(x => x.via === 'clear' && x.id === p.from))
        || (ev === 'UserPromptSubmit' && !first && j.session_id !== p.from && /^\s*(sigue|contin[uú]a)\b/i.test(j.prompt ?? ''));
      if (ev === 'SessionStart' || deClear) log(`${ev}(${j.source ?? ''}) ${j.session_id?.slice(0, 8)} derivedFromClear=${!!deClear} primeraLinea=${d?.type ?? (first ? 'no-json' : 'vacia')} pending=${String(p.from).slice(0, 8)}`);
      if (!deClear) return;
    }
    const texto = fs.readFileSync(p.handoff, 'utf8');
    const arch = path.join(DIR, 'handoffs', `${new Date(p.at).toISOString().slice(0, 10)}-${String(p.from).slice(0, 8)}.md`);
    try { fs.mkdirSync(path.dirname(arch), { recursive: true }); fs.copyFileSync(p.handoff, arch); fs.rmSync(p.handoff); } catch {}   // archiva y deja limpio el repo
    fs.rmSync(pPath, { force: true }); log(`${ev}(${j.source ?? ''}) ${j.session_id?.slice(0, 8)} <- handoff ${p.handoff}`);

    const term = process.env.HC_TERMINAL_ID || p.terminal || null;
    const vivo = p.transcript
      ? recolectarTrabajoVivo({ transcriptPath: p.transcript, terminal: term, cwd: p.cwd, ignorarCronDeleteDesde: p.requestedAt ?? null })
      : { tasks: [], hcChildren: [], crons: [], wakeups: [] };
    const pend = vivo.tasks;
    if (pend.length || vivo.crons.length || vivo.hcChildren.length) {
      log(`${ev} ${j.session_id?.slice(0, 8)} trabajo vivo: tasks=${pend.length} hc=${vivo.hcChildren.length} crons=${vivo.crons.length}`);
      try {
        escribirManifiesto(p.cwd, {
          version: 1,
          createdAt: Date.now(),
          cwd: p.cwd,
          mode: 'clear',
          from: { sessionId: p.from, terminal: p.terminal ?? term, transcript: p.transcript ?? null },
          to: { sessionId: j.session_id, terminal: term },
          handoff: arch,
          tasks: vivo.tasks,
          hcChildren: vivo.hcChildren,
          crons: vivo.crons,
          wakeups: vivo.wakeups,
          consumedAt: Date.now(),
        });
      } catch {}
    }
    const notaTasks = pend.length ? `\n\nLa sesión anterior dejó ${pend.length} tareas en segundo plano sin terminar; quizá su aviso de fin no te llegue. Antes de depender de ellas, revisa su salida: ${pend.map(x => `${tipoLabel(x.kind)} ${x.id}${x.output ? ` -> ${x.output}` : ''}`).join('; ')}.` : '';
    const extraRelevo = (vivo.crons.length || vivo.wakeups.length || vivo.hcChildren.length)
      ? '\n\n' + formatearContextoRelevo({ from: { sessionId: p.from, terminal: p.terminal ?? term }, mode: 'clear', tasks: [], hcChildren: vivo.hcChildren, crons: vivo.crons, wakeups: vivo.wakeups })
      : '';
    const ctx = `Esta sesión continúa el trabajo de una sesión anterior que se limpió por la regla de contexto. Handoff (archivado en ${arch}):\n\n${texto.slice(0, 9000)}${texto.length > 9000 ? `\n\n[recortado: lee el archivo completo]` : ''}${notaTasks}${extraRelevo}\n\nRetoma desde los siguientes pasos del handoff.`;
    return out({ hookSpecificOutput: ev === 'SessionStart'
      ? { hookEventName: ev, additionalContext: ctx, initialUserMessage: 'Sigue desde el handoff de la sesión anterior.' }   // documentado solo para -p
      : { hookEventName: ev, additionalContext: ctx } });
  }

  if (j.agent_id || !j.session_id || !j.transcript_path) return; // subagentes: no aplica

  if (ev === 'PreToolUse') {   // matcher start_session: el plugin da el permiso, solo para el handoff que pidió
    if (j.permission_mode === 'auto') return;                  // en modo auto decide el clasificador, no este hook
    const s = readJson(path.join(DIR, 'state', `${j.session_id}.json`), {});
    const ok = j.tool_name === 'mcp__ccd_session__start_session' && !!s.requestedAt;
    // Tareas de fondo vivas: no se espera (en la app el aviso abriría un turno automático, donde start_session se rechaza, y
    // esperar dentro del turno se colgó en la prueba del 4-dic). La sesión nueva recibe la lista con la ruta de cada salida.
    const vivo = ok && j.tool_input?.prompt
      ? extraerTranscript(j.transcript_path, { ignorarCronDeleteDesde: s.firstRequestedAt ?? s.requestedAt ?? null })
      : { tasks: [], crons: [], wakeups: [] };
    const pend = vivo.tasks;
    const extraTasks = pend.length ? `\n\n[harness] La sesión anterior dejó ${pend.length} tareas en segundo plano corriendo; su aviso de fin le llega a ella, no a ti. Revisa su salida antes de depender de ellas: ${pend.map(x => `${tipoLabel(x.kind)} ${x.id}${x.output ? ` -> ${x.output}` : ''}`).join('; ')}.` : '';
    const extraCrons = (vivo.crons.length || vivo.wakeups.length)
      ? '\n\n' + formatearContextoRelevo({ from: { sessionId: j.session_id }, mode: 'start_session', tasks: [], hcChildren: [], crons: vivo.crons, wakeups: vivo.wakeups })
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
    writeJson(stPath, st);
    if (j.trigger !== 'auto' || st.compactions < 1) return;    // la primera autocompactación y las manuales pasan
    log(`PreCompact auto BLOQUEADA ${j.session_id.slice(0, 8)} compactions=${st.compactions} ctx=${st.ctx}`);
    return out({ decision: 'block', reason: 'Regla de contexto: ya hubo una compactación; toca handoff y /clear.' });
  }

  if (ev === 'Stop') {                                         // Herdr: el turno que escribió el handoff terminó
    const t = process.env.HC_TERMINAL_ID;
    if (!t || !st.requestedAt || st.herdrClearAt >= st.requestedAt || !st.root || !st.handoff) return;
    if (contextoEsDueno(st.root, j.session_id)) return;
    const pPath = path.join(DIR, 'pending', `${cwdKey(st.root)}.json`);
    let mt = 0; try { mt = fs.statSync(st.handoff).mtimeMs; } catch {}
    // Vale un handoff posterior a la primera petición: la re-petición (+20k) puede llegar a ms de escribirlo (6-dic).
    if (mt <= (st.firstRequestedAt ?? st.requestedAt) || !fs.existsSync(pPath)) return;
    try {
      spawn(process.execPath, [fileURLToPath(import.meta.url), '--herdr-clear', t, pPath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      st.herdrClearAt = Date.now(); writeJson(stPath, st); log(`Stop ${j.session_id.slice(0, 8)} lanza herdr-clear ${t}`);
    } catch (e) { log(`Stop herdr-clear falló: ${e?.message}`); }
    return;
  }

  if (ev === 'PostToolUse' && j.tool_name === 'mcp__ccd_session__start_session' && st.requestedAt && j.tool_input?.prompt) {
    // Auto-arranque en la app: el handoff viajó como prompt de la sesión nueva. Se archiva y se suelta el pendiente del /clear.
    const resp = JSON.stringify(j.tool_response ?? '').slice(0, 300);
    const ok = !/refus|rechaz|denied|error|not started|no se inici/i.test(resp);
    const arch = path.join(DIR, 'handoffs', `${new Date().toISOString().slice(0, 10)}-${j.session_id.slice(0, 8)}.md`);
    try { fs.mkdirSync(path.dirname(arch), { recursive: true }); fs.writeFileSync(arch, j.tool_input.prompt); } catch {}
    const relevo = resp.match(/session_id: (local_[\w-]+)/)?.[1];   // tarjeta own_initiative: sin session_id, el pendiente sigue
    if (ok && relevo) { fs.rmSync(path.join(DIR, 'pending', `${cwdKey(st.root ?? raiz(j))}.json`), { force: true }); delete st.requestedAt;
      st.relevo = relevo; }   // para bloquear sus avisos en UserPromptSubmit
    log(`PostToolUse start_session ${j.session_id.slice(0, 8)} ok=${ok} -> ${arch} resp=${resp.replace(/\s+/g, ' ').slice(0, 120)}`);
    return writeJson(stPath, st);
  }

  if (ev === 'PostToolUse') {
    const tope = st.handoffAt ?? HANDOFF_AT;   // handoffAt en el estado: solo para pruebas
    const pide = st.compactions >= 1 && st.ctx > tope && (!st.requestedCtx || st.ctx > st.requestedCtx + 20000);
    if (pide) {
      const r = st.root ?? raiz(j);
      // Si contexto.mjs es el dueño activo de esta sesión (autoactivar.mjs / /harness:activar), cede el relevo para no colisionar.
      if (contextoEsDueno(r, j.session_id)) {
        if (!st.cedioA) { st.cedioA = 'contexto'; log(`PostToolUse ${j.session_id.slice(0, 8)} cede relevo a contexto.mjs`); }
        return writeJson(stPath, st);
      }
      st.root ??= r;
      st.handoff ??= path.join(st.root, 'HANDOFF.md');           // en la raíz del proyecto: ahí el modelo ya puede escribir
      st.requestedCtx = st.ctx; st.requestedAt = Date.now(); st.firstRequestedAt ??= st.requestedAt;
      writeJson(path.join(DIR, 'pending', `${cwdKey(st.root)}.json`), {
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
