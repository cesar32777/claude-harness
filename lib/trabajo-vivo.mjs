// Extracción, persistencia y formato del trabajo vivo de una sesión de Claude Code.
// Compartido por contexto.mjs, compacta.mjs, autoactivar.mjs y vigia.mjs.
// Captura: subagentes Agent, Bash/Monitor en segundo plano, CronCreate/ScheduleWakeup e hijos hc (transitivo).
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';

export const MANIFEST_REL = path.join('.claude', 'harness-relevo.json');
export const LABEL_LIVE = 'harness.trabajo_vivo';
export const LABEL_HANDED_TO = 'harness.relevada_a';
export const LABEL_OWNER = 'harness.owner';

export function hcCmd() {
  const v = process.env.HARNESS_HC;
  if (!v) return ['hc', []];
  if (v.startsWith('[')) {
    const [c, ...pre] = JSON.parse(v);
    return [c, pre];
  }
  return [process.execPath, [v]];
}

export function hcSync(args, timeout = 5000) {
  try {
    const [cmd, pre] = hcCmd();
    return execFileSync(cmd, [...pre, ...args], {
      timeout,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
  } catch {
    return null;
  }
}

export function hcAsync(args, timeout = 15000) {
  return new Promise(resolve => {
    const [cmd, pre] = hcCmd();
    execFile(cmd, [...pre, ...args], { windowsHide: true, timeout }, (e, so) => {
      resolve(e ? null : String(so));
    });
  });
}

export function hcJsonSync(args, timeout = 5000) {
  const s = hcSync(args, timeout);
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

export function hcJsonAsync(args, timeout = 15000) {
  return hcAsync(args, timeout).then(s => {
    if (!s) return null;
    try { return JSON.parse(s); } catch { return null; }
  });
}

const cleanOneLine = (s, max = 140) =>
  String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const parseMs = ts => {
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') {
    const n = Date.parse(ts);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

const resultText = content => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(x => x?.text ?? '').join('\n');
  return '';
};

const LANZA_RE = /^(?:Async agent launched[\s\S]*?agentId:\s*|Command running in background with ID:\s*|Monitor started \(task\s+)([\w-]+)/;
const OUTPUT_RE = /(?:Output is being written to:\s*|output_file:\s*)([^\s"'<>]+\.output)/;
const TASK_END_RE = /<task-id>([\w-]+)<\/task-id>(?:(?!<task-id>)[\s\S]){0,800}?(?:<status>(completed|failed|killed|stopped)<\/status>|Monitor expired)/g;
const STOPPED_RE = /Successfully stopped task:\s*([\w-]+)/g;

// Escanea un transcript JSONL y devuelve { tasks, crons, wakeups } vivos en el instante `ahora`.
// Si se pasa `ignorarCronDeleteDesde` (ms), los CronDelete posteriores a ese instante no borran
// el cron del manifiesto (permite que la sesión vieja borre sus crons al preparar el handoff sin perderlos).
export function extraerTranscript(transcriptPath, { ignorarCronDeleteDesde = null, ahora = Date.now() } = {}) {
  const vacio = { tasks: [], crons: [], wakeups: [] };
  if (!transcriptPath) return vacio;
  let txt = '';
  try { txt = fs.readFileSync(transcriptPath, 'utf8'); } catch { return vacio; }

  const uses = new Map();        // tool_use.id -> { name, input, tsMs }
  const tasks = new Map();       // taskId -> { id, kind, description, output, state, timeoutAt }
  const endedTasks = new Set();
  const crons = new Map();       // cronId -> { id, cron, recurring, durable, humanSchedule, prompt, nextFireAt, maxAgeMs, createdAt }
  const deletedCrons = new Set();
  let lastWakeupUseId = null;
  let wakeup = null;

  for (const line of txt.split('\n')) {
    if (!line) continue;

    // 1. Notificaciones de fin de tareas (en cualquier tipo de entrada: queue-operation, user, attachment)
    if (line.includes('<task-id>')) {
      for (const m of line.matchAll(TASK_END_RE)) endedTasks.add(m[1]);
    }
    if (line.includes('Successfully stopped task:')) {
      for (const m of line.matchAll(STOPPED_RE)) endedTasks.add(m[1]);
    }

    // Filtro rápido para evitar JSON.parse en líneas irrelevantes
    if (!/(?:"tool_use"|"tool_result"|toolUseResult)/.test(line)) continue;

    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const tsMs = parseMs(o.timestamp) ?? ahora;

    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (c?.type !== 'tool_use' || !c.id) continue;
        const name = c.name;
        if (['Agent', 'Bash', 'Monitor', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'TaskStop'].includes(name)) {
          uses.set(c.id, { name, input: c.input ?? {}, tsMs });
          if (name === 'CronDelete' && c.input?.id) {
            if (!ignorarCronDeleteDesde || tsMs < ignorarCronDeleteDesde) {
              deletedCrons.add(String(c.input.id));
            }
          }
          if (name === 'ScheduleWakeup') {
            lastWakeupUseId = c.id;
          }
        }
      }
      continue;
    }

    if (o.type === 'user' && Array.isArray(o.message?.content)) {
      const tur = o.toolUseResult && typeof o.toolUseResult === 'object' ? o.toolUseResult : null;
      for (const c of o.message.content) {
        if (c?.type !== 'tool_result') continue;
        const u = uses.get(c.tool_use_id);
        const text = resultText(c.content);

        // TaskStop exitoso
        if (u?.name === 'TaskStop' && !c.is_error && u.input?.task_id) {
          endedTasks.add(String(u.input.task_id));
        }

        // CronCreate
        if (u?.name === 'CronCreate' && !c.is_error) {
          const cid = tur?.id ?? text.match(/\b(?:id|job)[:\s]+([a-f0-9]{6,})\b/i)?.[1];
          if (cid && u.input?.cron && u.input?.prompt) {
            crons.set(String(cid), {
              id: String(cid),
              cron: String(u.input.cron),
              recurring: Boolean(tur?.recurring ?? u.input.recurring ?? true),
              durable: Boolean(tur?.durable ?? u.input.durable ?? false),
              humanSchedule: String(tur?.humanSchedule ?? u.input.cron),
              prompt: String(u.input.prompt),
              nextFireAt: typeof tur?.nextFireAt === 'number' ? tur.nextFireAt : null,
              maxAgeMs: typeof tur?.maxAgeMs === 'number' ? tur.maxAgeMs : 7 * 86400e3,
              createdAt: tsMs,
            });
          }
        }

        // ScheduleWakeup
        if (u?.name === 'ScheduleWakeup' && !c.is_error && c.tool_use_id === lastWakeupUseId) {
          const sf = typeof tur?.scheduledFor === 'number'
            ? tur.scheduledFor
            : (typeof u.input?.delaySeconds === 'number' ? tsMs + u.input.delaySeconds * 1000 : null);
          if (sf) {
            wakeup = {
              id: String(c.tool_use_id),
              reason: cleanOneLine(u.input?.reason ?? 'Wakeup', 160),
              prompt: u.input?.prompt ? String(u.input.prompt) : '',
              scheduledFor: sf,
            };
          }
        }

        // Tareas de fondo: Agent, Bash, Monitor (por texto del tool_result o por toolUseResult)
        let tid = null, kind = null, output = null, timeoutAt = null;
        const m = text.match(LANZA_RE);
        if (m) {
          tid = m[1];
          kind = text.startsWith('Async') ? 'subagent' : text.startsWith('Monitor') ? 'monitor' : 'bash';
          output = text.match(OUTPUT_RE)?.[1] ?? null;
        } else if (tur?.backgroundTaskId) {
          tid = String(tur.backgroundTaskId);
          kind = 'bash';
        } else if (tur?.taskId && u?.name === 'Monitor') {
          tid = String(tur.taskId);
          kind = 'monitor';
          timeoutAt = tsMs + (typeof tur.timeoutMs === 'number' ? tur.timeoutMs : 300000);
        } else if (tur?.agentId && u?.name === 'Agent') {
          tid = String(tur.agentId);
          kind = 'subagent';
        }

        if (tid) {
          if (!output) output = tur?.outputFile ?? tur?.output_file ?? text.match(OUTPUT_RE)?.[1] ?? null;
          if (kind === 'monitor' && !timeoutAt) {
            const tm = typeof tur?.timeoutMs === 'number' ? tur.timeoutMs : (typeof u?.input?.timeout_ms === 'number' ? u.input.timeout_ms : null);
            if (tm) timeoutAt = tsMs + tm;
          }
          const desc = u?.input?.description
            ? cleanOneLine(u.input.description)
            : (u?.input?.command ? cleanOneLine(u.input.command) : cleanOneLine(u?.input?.prompt ?? '', 120));
          tasks.set(tid, { id: tid, kind, description: desc, output: output || null, state: 'working', timeoutAt });
        }
      }
    }
  }

  const vivasTasks = [];
  for (const [id, t] of tasks) {
    if (endedTasks.has(id)) continue;
    if (t.timeoutAt && t.timeoutAt < ahora) continue;
    vivasTasks.push({ id: t.id, kind: t.kind, description: t.description, output: t.output, state: t.state });
  }

  const vivasCrons = [];
  for (const [id, c] of crons) {
    if (deletedCrons.has(id)) continue;
    if (c.durable) continue; // Claude Code ya los persiste en .claude/scheduled_tasks.json
    if (!c.recurring && c.nextFireAt && c.nextFireAt < ahora - 120e3) continue;
    if (c.recurring && c.createdAt && (ahora - c.createdAt) > c.maxAgeMs) continue;
    vivasCrons.push({
      id: c.id,
      cron: c.cron,
      recurring: c.recurring,
      humanSchedule: c.humanSchedule,
      prompt: c.prompt,
      nextFireAt: c.nextFireAt,
    });
  }

  const vivasWakeups = (wakeup && wakeup.scheduledFor > ahora) ? [wakeup] : [];
  return { tasks: vivasTasks, crons: vivasCrons, wakeups: vivasWakeups };
}

export function leerManifiesto(cwd) {
  if (!cwd) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(cwd, MANIFEST_REL), 'utf8'));
  } catch {
    return null;
  }
}

export function escribirManifiesto(cwd, manifest) {
  const dest = path.join(cwd, MANIFEST_REL);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const body = JSON.stringify(manifest, null, 2);
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, dest);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    fs.writeFileSync(dest, body);
  }
  return dest;
}

// Recolecta todo el trabajo vivo combinando transcript + hc (records e hijos) + arrastre transitivo del manifiesto previo.
export function recolectarTrabajoVivo({
  transcriptPath,
  terminal = null,
  cwd = null,
  ignorarCronDeleteDesde = null,
  ahora = Date.now(),
  previoManifiesto = null,
} = {}) {
  const prev = previoManifiesto ?? leerManifiesto(cwd);
  const base = extraerTranscript(transcriptPath, { ignorarCronDeleteDesde, ahora });
  const tasksMap = new Map();
  for (const t of base.tasks) {
    tasksMap.set(t.id, { ...t, fromTerminal: terminal || null });
  }

  const hcChildrenMap = new Map();

  if (terminal) {
    // 1. Cruzar con records vivos de la terminal actual
    const curTerm = hcJsonSync(['get', terminal, '--json'], 4000);
    const recs = curTerm?.records ?? {};
    for (const [rid, r] of Object.entries(recs)) {
      if (!r) continue;
      if (['working', 'blocked'].includes(r.state)) {
        if (!tasksMap.has(rid)) {
          tasksMap.set(rid, {
            id: rid,
            kind: rid.startsWith('b') ? 'bash' : 'subagent',
            description: cleanOneLine(r.title ?? ''),
            output: null,
            state: r.state,
            fromTerminal: terminal,
          });
        } else {
          const ex = tasksMap.get(rid);
          if (!ex.description && r.title) ex.description = cleanOneLine(r.title);
          ex.state = r.state;
        }
      } else if (r.state === 'done' && tasksMap.has(rid)) {
        // Conservamos la referencia con state='done' para que la nueva sesión lea su output si no se procesó
        tasksMap.get(rid).state = 'done';
      }
    }

    // 2. Consultar hijos hc vivos (propios + etiquetados harness.owner=terminal + transitivos del manifiesto previo)
    const lsAll = hcJsonSync(['ls', '--all', '--json'], 4000) ?? hcJsonSync(['ls', '--json'], 4000);
    const terms = Array.isArray(lsAll?.terminals) ? lsAll.terminals : [];
    const byAddr = new Map(terms.map(x => [x.address, x]));

    const candidatos = new Set();
    for (const x of terms) {
      if (x.state === 'live' && (x.parent === terminal || x.labels?.[LABEL_OWNER] === terminal)) {
        candidatos.add(x.address);
      }
    }
    // `hc ls --json` puede omitir `labels`; consultamos explícitamente por filtro de etiqueta.
    const lsOwned = hcJsonSync(['ls', '--label', `${LABEL_OWNER}=${terminal}`, '--json'], 4000);
    for (const x of lsOwned?.terminals ?? []) {
      if (x.state === 'live') {
        candidatos.add(x.address);
        if (!byAddr.has(x.address)) byAddr.set(x.address, x);
      }
    }
    for (const old of prev?.hcChildren ?? []) {
      const live = byAddr.get(old.address);
      if (live && live.state === 'live') candidatos.add(old.address);
    }

    for (const addr of candidatos) {
      const row = byAddr.get(addr);
      if (!row) continue;
      const detail = hcJsonSync(['get', addr, '--json'], 2500);
      hcChildrenMap.set(addr, {
        address: addr,
        name: row.name ?? detail?.name ?? null,
        cwd: row.cwd ?? detail?.cwd ?? null,
        parent: row.parent ?? detail?.parent ?? null,
        die_with_parent: typeof detail?.die_with_parent === 'boolean' ? detail.die_with_parent : null,
        state: 'live',
      });
    }

    // 3. Arrastre transitivo de tasks de terminales anteriores todavía vivas y trabajando
    const prevTermsChecked = new Map();
    for (const pt of prev?.tasks ?? []) {
      if (!pt?.id || tasksMap.has(pt.id) || pt.state === 'done' || !pt.fromTerminal || pt.fromTerminal === terminal) continue;
      if (!prevTermsChecked.has(pt.fromTerminal)) {
        prevTermsChecked.set(pt.fromTerminal, hcJsonSync(['get', pt.fromTerminal, '--json'], 2500));
      }
      const info = prevTermsChecked.get(pt.fromTerminal);
      const rState = info?.records?.[pt.id]?.state;
      if (info?.state === 'live' && ['working', 'blocked'].includes(rState)) {
        tasksMap.set(pt.id, { ...pt, state: rState });
      }
    }
  }

  return {
    tasks: [...tasksMap.values()],
    hcChildren: [...hcChildrenMap.values()],
    crons: base.crons,
    wakeups: base.wakeups,
  };
}

export function tieneTrabajoVivo(m) {
  return Boolean(
    m?.tasks?.some(t => t.state !== 'done') ||
    m?.hcChildren?.some(c => c.state === 'live')
  );
}

export function tieneAlgoQueRetomar(m) {
  return Boolean(
    m?.tasks?.length ||
    m?.hcChildren?.length ||
    m?.crons?.length ||
    m?.wakeups?.length
  );
}

// Formatea el manifiesto en instrucciones claras y ejecutables para la sesión nueva.
export function formatearContextoRelevo(m) {
  if (!tieneAlgoQueRetomar(m)) return '';
  const lineas = [
    `[HARNESS — MANIFIESTO DE TRABAJO VIVO DEL RELEVO (.claude/harness-relevo.json)]`,
    `Origen: sesión ${String(m.from?.sessionId ?? '?').slice(0, 8)}${m.from?.terminal ? ` (terminal ${m.from.terminal})` : ''}, modo ${m.mode ?? 'relevo'}.`,
  ];

  if (m.crons?.length) {
    lineas.push('', '### 1. Revisiones programadas (CronCreate) — RECREAR PRIMERO');
    lineas.push('Las revisiones de sesión no sobreviven al relevo. Antes de continuar, recréalas con `CronCreate` usando exactamente estos parámetros:');
    for (const c of m.crons) {
      const prox = c.nextFireAt ? `, nextFireAt=${new Date(c.nextFireAt).toISOString()}` : '';
      lineas.push(`- cron="${c.cron}", recurring=${c.recurring}${prox} (id anterior ${c.id})`);
      lineas.push(`  prompt: ${JSON.stringify(c.prompt)}`);
    }
  }

  if (m.wakeups?.length) {
    lineas.push('', '### Revisiones ScheduleWakeup pendientes');
    for (const w of m.wakeups) {
      const segs = Math.max(60, Math.round((w.scheduledFor - Date.now()) / 1000));
      lineas.push(`- programar en ~${segs}s (${new Date(w.scheduledFor).toISOString()}), reason=${JSON.stringify(w.reason)}${w.prompt ? `, prompt=${JSON.stringify(w.prompt)}` : ''}`);
    }
  }

  if (m.hcChildren?.length) {
    lineas.push('', '### 2. Terminales hijas hc / agentes Neon vivos');
    lineas.push('IMPORTANTE: si cambiaste de terminal, `hc wait --children` no verá hijas de la terminal anterior. Vigílalas por dirección explícita (`hc get <dir> --json`, `hc wait <dir>`, `hc read <dir>`):');
    for (const h of m.hcChildren) {
      const dwp = h.die_with_parent === true ? ' [ADVERTENCIA: die_with_parent=true; no cerrar terminal padre ' + (h.parent ?? '?') + ']'
        : h.die_with_parent === false ? ' [outlive-parent]' : '';
      lineas.push(`- ${h.address}${h.name ? ` (${h.name})` : ''} parent=${h.parent ?? '?'} state=${h.state}${h.cwd ? ` cwd=${h.cwd}` : ''}${dwp}`);
    }
  }

  if (m.tasks?.length) {
    lineas.push('', '### 3. Subagentes Agent y tareas Bash/Monitor vivos de la sesión anterior');
    lineas.push('Corren en la sesión anterior; sus `<task-notification>` llegan allá. El vigía del harness te enviará una nota cuando terminen y puedes leer su archivo `.output` directamente. No cierres la terminal origen mientras sigan activos:');
    for (const t of m.tasks) {
      lineas.push(`- [${t.kind}] ${t.id} (estado=${t.state}${t.fromTerminal ? `, terminal=${t.fromTerminal}` : ''})${t.description ? ` — ${t.description}` : ''}${t.output ? ` -> ${t.output}` : ''}`);
    }
  }

  return lineas.join('\n');
}
