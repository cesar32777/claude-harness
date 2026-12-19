// Hook SessionStart (0.8.3+): el harness queda activo en todas las sesiones, sin /harness:activar.
// Registra la sesión que arranca en .claude/harness.local.json de su carpeta. Si el archivo ya apunta a esta
// sesión (la abrió el relevo de contexto.mjs con --session-id), no toca su estado e inyecta el manifiesto
// de trabajo vivo (.claude/harness-relevo.json) en additionalContext para recrear crons y vigilar tareas/hijos hc.
// Apagar: HARNESS_OFF=1 (global) o "auto": false en el harness.local.json de la carpeta.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  leerManifiesto,
  escribirManifiesto,
  tieneAlgoQueRetomar,
  tieneTrabajoVivo,
  formatearContextoRelevo,
  hcSync,
  LABEL_LIVE,
  LABEL_HANDED_TO,
  LABEL_OWNER,
} from '../lib/trabajo-vivo.mjs';

if (process.env.HARNESS_OFF === '1') process.exit(0);
const out = o => process.stdout.write(JSON.stringify(o));

let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
  let j; try { j = JSON.parse(s); } catch { return; }
  if (!j.session_id || !j.cwd || j.agent_id) return;
  const dir = path.join(j.cwd, '.claude'), file = path.join(dir, 'harness.local.json');
  let st = {}; try { st = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch {}

  // 1. Si esta sesión es destino de un relevo de contexto.mjs, inyectar el manifiesto de trabajo vivo.
  const m = leerManifiesto(j.cwd);
  if (m && !m.consumedAt && m.to?.sessionId === j.session_id) {
    const curTerm = process.env.HC_TERMINAL_ID || null;
    const faltabaTerminal = !m.to.terminal && !!curTerm;
    if (curTerm) m.to.terminal = curTerm;
    m.consumedAt = Date.now();
    const manifestPath = escribirManifiesto(j.cwd, m);

    // Respaldo: si tab.new no devolvió el id de terminal, aplicamos etiquetas y lanzamos el vigía al arrancar aquí.
    if (faltabaTerminal && m.from?.terminal && !process.env.HARNESS_DRY_RUN) {
      const vivoActivo = tieneTrabajoVivo(m);
      const oldLabels = [`${LABEL_HANDED_TO}=${curTerm}`];
      if (vivoActivo) oldLabels.push(`${LABEL_LIVE}=1`);
      hcSync(['label', m.from.terminal, ...oldLabels], 4000);
      for (const h of m.hcChildren ?? []) {
        hcSync(['label', h.address, `${LABEL_OWNER}=${curTerm}`], 4000);
      }
      if (vivoActivo && process.env.HARNESS_NO_VIGIA !== '1') {
        try {
          const vigiaScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'vigia.mjs');
          spawn(process.execPath, [vigiaScript, m.from.terminal, curTerm, manifestPath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          }).unref();
        } catch {}
      }
      // Actualizar relevoTerminal en el estado de la sesión vieja para UserPromptSubmit
      try {
        const stOld = path.join(os.homedir(), '.claude', 'harness', 'state', `${m.from.sessionId}.json`);
        const prev = JSON.parse(fs.readFileSync(stOld, 'utf8'));
        fs.writeFileSync(stOld, JSON.stringify({ ...prev, relevoTerminal: curTerm }, null, 2));
      } catch {}
    }

    const texto = formatearContextoRelevo(m);
    if (texto) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(
          path.join(dir, 'harness.log'),
          `${new Date().toISOString()} relevo inyectado session=${j.session_id.slice(0, 8)} tasks=${m.tasks?.length ?? 0} hc=${m.hcChildren?.length ?? 0} crons=${m.crons?.length ?? 0}\n`
        );
      } catch {}
      out({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: texto } });
    }
  }

  // 2. Autoactivar harness.local.json (sin pisar si ya apunta a esta sesión de relevo)
  if (st.auto === false) return;
  if (st.session === j.session_id && !st.halted) return;       // sesión del relevo: ya está registrada
  let head = null; try { head = execSync('git rev-parse HEAD', { cwd: j.cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
  const keep = Object.fromEntries(['limit', 'model', 'effort', 'auto'].filter(k => st[k] !== undefined).map(k => [k, st[k]]));
  const nuevo = { ...keep, session: j.session_id, gen: st.session ? (st.gen ?? 1) : 1, startHead: head };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(nuevo, null, 2));
    fs.appendFileSync(path.join(dir, 'harness.log'), `${new Date().toISOString()} autoactivar ${j.source ?? ''} session=${j.session_id.slice(0, 8)}\n`);
  } catch {}
});
