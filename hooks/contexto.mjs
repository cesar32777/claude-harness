// Hook PostToolUse: tope de contexto con handoff a una sesión nueva en otra terminal.
// Solo actúa en la sesión registrada en .claude/harness.local.json (la escribe autoactivar.mjs en cada SessionStart, o /harness:activar).
// En relevo con trabajo vivo: guarda .claude/harness-relevo.json (subagentes, Bash/Monitor, CronCreate, hijos hc),
// etiqueta en Herdr (harness.relevada_a, harness.trabajo_vivo, harness.owner en hijos hc), lanza lib/vigia.mjs
// y marca la sesión vieja como relevada para que compacta.mjs bloquee avisos repetidos en la pestaña vieja.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import { spawn, execSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  recolectarTrabajoVivo,
  escribirManifiesto,
  tieneTrabajoVivo,
  tieneAlgoQueRetomar,
  hcSync,
  LABEL_LIVE,
  LABEL_HANDED_TO,
  LABEL_OWNER,
} from '../lib/trabajo-vivo.mjs';

let LOG = null;
const log = m => LOG && fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
const out = o => console.log(JSON.stringify(o));
const head = cwd => { try { return execSync('git rev-parse HEAD', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return null; } };
const cwdKey = cwd => crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 16);
const HARNESS_DIR = path.join(os.homedir(), '.claude', 'harness');

// Programas sobreescribibles para tests; valor '["node","fake.mjs"]' = comando + args previos.
const prog = (v, d) => { const x = process.env[v] || d; return x.startsWith('[') ? JSON.parse(x) : [x]; };
const run = (v, d, args, timeout) => { const [c, ...pre] = prog(v, d); return execFileSync(c, [...pre, ...args], { timeout, stdio: ['ignore', 'pipe', 'pipe'] }).toString(); };

// Herdr: abre la sesión nueva como tab en el mismo space. Devuelve { ok, terminal }.
const herdrTab = (j, st, next, model, effort, prompt) => {
  try {
    const id = process.env.HC_TERMINAL_ID;
    const space = JSON.parse(run('HARNESS_HC', 'hc', ['get', id, '--json'], 5000)).labels?.['herdr.space'];
    if (typeof space !== 'string' || !space) throw new Error('sin herdr.space');
    const argv = JSON.stringify(['claude', '--session-id', next, '--model', model, '--effort', effort, prompt]);
    const args = ['do', 'tab.new', '--space', space, '--folder', j.cwd, '--name', `Continúa (gen ${st.gen + 1})`, '--argv', argv];
    if (process.env.HARNESS_DRY_RUN) { log(`-> (dry-run) herdr-app ${JSON.stringify(args)}`); return { ok: true, terminal: null }; }
    const o = run('HARNESS_HERDR_APP', 'herdr-app', args, 15000);
    if (/"error"/.test(o)) throw new Error(`herdr-app: ${o.trim().slice(0, 200)}`);
    let newTerm = null;
    try { const parsed = JSON.parse(o); if (typeof parsed?.terminal === 'string') newTerm = parsed.terminal; } catch {}
    log(`-> tab herdr abierto en ${space}${newTerm ? ` (${newTerm})` : ''}`);
    return { ok: true, terminal: newTerm };
  } catch (e) { log(`-> herdr falló (${String(e.message).split('\n')[0]}): uso wt.exe`); return { ok: false, terminal: null }; }
};

const marcarRelevoEstado = (oldSid, nextSid, newTerm, manifestPath, cwd) => {
  try {
    const stFile = path.join(HARNESS_DIR, 'state', `${oldSid}.json`);
    let prev = {}; try { prev = JSON.parse(fs.readFileSync(stFile, 'utf8')); } catch {}
    fs.mkdirSync(path.dirname(stFile), { recursive: true });
    fs.writeFileSync(stFile, JSON.stringify({
      ...prev,
      relevo: nextSid,
      relevoTerminal: newTerm ?? prev.relevoTerminal ?? null,
      relevoManifest: manifestPath ?? prev.relevoManifest ?? null,
      relevoAt: Date.now(),
    }, null, 2));
  } catch {}
  // Evita colisión con compacta.mjs: si dejó un pending para esta misma sesión, se limpia.
  try {
    const pFile = path.join(HARNESS_DIR, 'pending', `${cwdKey(cwd)}.json`);
    const p = JSON.parse(fs.readFileSync(pFile, 'utf8'));
    if (p?.from === oldSid) fs.rmSync(pFile, { force: true });
  } catch {}
};

let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
  const j = JSON.parse(s);
  if (j.agent_id) return;                                    // subagente: trae session_id y transcript_path de la sesión padre; medirlo le pediría a él el handoff de la padre
  const stPath = path.join(j.cwd, '.claude', 'harness.local.json');
  if (!fs.existsSync(stPath)) return;                        // freno 3: sin archivo de estado, el plugin no hace nada
  LOG = path.join(j.cwd, '.claude', 'harness.log');
  const st = JSON.parse(fs.readFileSync(stPath, 'utf8').replace(/^﻿/, ''));
  if (st.halted) return;                                     // detenido por un freno: espera a /harness:activar
  if (st.session !== j.session_id) return;                   // solo la sesión activada (o la que recibió el handoff)
  const save = () => fs.writeFileSync(stPath, JSON.stringify(st, null, 2));
  st.gen ??= 1;

  const totals = []; let lastModel = null;                   // modelo de la última respuesta: la sesión nueva lo hereda
  for (const l of fs.readFileSync(j.transcript_path, 'utf8').split('\n')) {
    try { const o = JSON.parse(l); const u = o.message?.usage, m = o.message?.model;
      if (o.type === 'assistant' && !o.isSidechain && /^claude-/.test(m ?? '')) lastModel = m;   // ignora "<synthetic>"
      if (o.type === 'assistant' && u) totals.push((u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0)); } catch {}
  }
  if (!totals.length) return;
  const cur = totals.at(-1), limit = st.limit ?? (st.extra ? totals[0] + st.extra : 250000);
  log(`gen=${st.gen} session=${j.session_id.slice(0,8)} ctx=${cur} limit=${limit} requested=${!!st.requestedAt}`);
  const handoff = path.join(j.cwd, 'HANDOFF.md');

  if (!st.requestedAt && cur > limit) {
    // 0.8.3: sin freno de generaciones ni de "sin commits" (el usuario lo pidió el 2026-12-09): el relevo sigue siempre.
    st.requestedAt = Date.now(); save(); log('-> pido handoff');
    return out({ decision: 'block', reason:
      `LIMITE DE CONTEXTO: ${cur} tokens (limite ${limit}). Deja la tarea donde está. Haz commit de lo hecho solo si las reglas del workspace lo permiten sin confirmación; si piden OK, no hagas commit. Si tienes revisiones CronCreate activas, bórralas con CronDelete para que no se disparen en esta pestaña vieja (el harness las preserva automáticamente en el manifiesto y la sesión nueva las recreará). No detengas subagentes Agent, tareas Bash/Monitor ni terminales hijas hc en curso: el harness se los pasa a la sesión nueva. Escribe HANDOFF.md en ${j.cwd} con: objetivo, qué está hecho, archivos y los siguientes pasos exactos. Después no hagas nada más.` });
  }
  if (st.requestedAt && fs.existsSync(handoff) && fs.statSync(handoff).mtimeMs > st.requestedAt) {
    const oldTerm = process.env.HC_TERMINAL_ID || null;
    const vivo = recolectarTrabajoVivo({
      transcriptPath: j.transcript_path,
      terminal: oldTerm,
      cwd: j.cwd,
      ignorarCronDeleteDesde: st.requestedAt,
    });
    const conTrabajo = tieneAlgoQueRetomar(vivo);
    const prompt = (conTrabajo
      ? 'Lee HANDOFF.md, aplica el manifiesto de trabajo vivo (.claude/harness-relevo.json: recrea las revisiones CronCreate y vigila tareas/hijos hc) y continua el trabajo desde ahi.'
      : 'Lee HANDOFF.md y continua el trabajo desde ahi.').replace(/;/g, '\\;');   // wt usa ; como separador
    const next = randomUUID();                               // solo esta sesión nueva hereda el turno
    const model = st.model ?? lastModel ?? 'claude-opus-5-5', effort = st.effort ?? 'high';
    let newTerm = null;
    const hr = oldTerm ? herdrTab(j, st, next, model, effort, prompt) : { ok: false, terminal: null };
    if (hr.ok) {
      newTerm = hr.terminal;
    } else if (process.env.HARNESS_DRY_RUN) {
      log(`-> (dry-run) abriria: claude --session-id ${next} --model ${model} "${prompt}"`);
    } else {
      // Sin las variables CLAUDE* heredadas: con CLAUDE_CODE_CHILD_SESSION la sesión nueva no guarda transcript.
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE')));
      spawn('wt.exe', ['-d', j.cwd, 'cmd', '/k', 'claude', '--session-id', next,
        '--model', model, '--effort', effort, prompt], { env, detached: true, stdio: 'ignore' }).unref();
    }

    const manifest = {
      version: 1,
      createdAt: Date.now(),
      cwd: j.cwd,
      mode: hr.ok ? 'tab.new' : 'wt',
      from: { sessionId: j.session_id, terminal: oldTerm, transcript: j.transcript_path },
      to: { sessionId: next, terminal: newTerm },
      handoff,
      tasks: vivo.tasks,
      hcChildren: vivo.hcChildren,
      crons: vivo.crons,
      wakeups: vivo.wakeups,
      consumedAt: null,
    };
    const manifestPath = escribirManifiesto(j.cwd, manifest);
    if (conTrabajo) {
      log(`-> manifiesto relevo: tasks=${vivo.tasks.length} hc=${vivo.hcChildren.length} crons=${vivo.crons.length} wakeups=${vivo.wakeups.length}`);
    }

    // Etiquetas Herdr + vigía (solo si no es dry-run y tenemos terminales reales/fakes)
    if (oldTerm && newTerm && !process.env.HARNESS_DRY_RUN) {
      const vivoActivo = tieneTrabajoVivo(vivo);
      const oldLabels = [`${LABEL_HANDED_TO}=${newTerm}`];
      if (vivoActivo) oldLabels.push(`${LABEL_LIVE}=1`);
      hcSync(['label', oldTerm, ...oldLabels], 4000);
      for (const h of vivo.hcChildren) {
        hcSync(['label', h.address, `${LABEL_OWNER}=${newTerm}`], 4000);
      }
      if (vivoActivo && process.env.HARNESS_NO_VIGIA !== '1') {
        try {
          const vigiaScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'vigia.mjs');
          spawn(process.execPath, [vigiaScript, oldTerm, newTerm, manifestPath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          }).unref();
          log(`-> vigia lanzado ${oldTerm}->${newTerm}`);
        } catch (e) { log(`-> vigia falló: ${e?.message}`); }
      }
    }

    marcarRelevoEstado(j.session_id, next, newTerm, manifestPath, j.cwd);
    st.gen += 1; st.session = next; st.startHead = head(j.cwd); st.requestedAt = null; save();
    log('-> handoff escrito: abro sesion nueva y detengo esta');
    return out({ continue: false, stopReason: 'Handoff escrito; sesión nueva abierta en otra ventana.' });
  }
});
