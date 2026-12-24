// Extracción y formato del trabajo vivo de una sesión de Claude Code (lo usa compacta.mjs).
// Captura: subagentes Agent, Bash/Monitor en segundo plano, CronCreate/ScheduleWakeup e hijas hc.
// Distingue agentes (subagentes Agent y agentes de CLI como Neon) de lo demás (Shell, Monitor, servidores):
// solo los agentes hacen que la sesión se compacte en vez de pasar el relevo.
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';

const CLI_AGENTE = /^(agy|claude|codex|gemini|opencode)(\.exe)?$/i;
const CMD_AGENTE = /(?:^|[\s;&|"'\/\\])(?:(?:agy|claude|gemini)(?:\.exe)?["']?\s(?:[^;&|]*\s)?(?:-p|--print)|codex(?:\.exe)?["']?\s+exec|opencode(?:\.exe)?["']?\s+run)\b/i;
// Ids de tareas de Claude Code: b… = Shell, m… = Monitor; el resto (a… = subagente) cuenta como agente.
export const esIdShell = id => /^[bm]/.test(id);
export const activo = r => ['working', 'blocked'].includes(r?.state);
export const esHijaAgente = x => x?.state === 'live' && !['idle', 'done'].includes(x.status)
  && (CLI_AGENTE.test(x.agent ?? '') || /^claude-code$/.test(x.agent ?? '') || /^neon\b/i.test(x.name ?? ''));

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

// Sin HC_TERMINAL_ID: con ella, `hc send` puede envolver el texto en <hc from=…> y /clear llegaría como mensaje.
export function hcAsync(args, timeout = 15000) {
  return new Promise(resolve => {
    const [cmd, pre] = hcCmd();
    const { HC_TERMINAL_ID, ...env } = process.env;
    execFile(cmd, [...pre, ...args], { windowsHide: true, timeout, env }, (e, so) => {
      resolve(e ? null : String(so));
    });
  });
}

export function hcJsonSync(args, timeout = 5000) {
  const s = hcSync(args, timeout);
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

const cleanOneLine = (s, max = 140) =>
  String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export const tipoLabel = k => k === 'subagent' ? 'subagente' : k === 'monitor' ? 'Monitor' : k === 'hc' ? 'agente en terminal' : 'comando';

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
          const agente = kind === 'subagent' || (kind === 'bash' && CMD_AGENTE.test(u?.input?.command ?? ''));
          tasks.set(tid, { id: tid, kind, agente, desde: tsMs, description: desc, output: output || null, state: 'working', timeoutAt });
        }
      }
    }
  }

  const vivasTasks = [];
  for (const [id, t] of tasks) {
    if (endedTasks.has(id)) continue;
    if (t.timeoutAt && t.timeoutAt < ahora) continue;
    vivasTasks.push({ id: t.id, kind: t.kind, agente: t.agente, desde: t.desde, description: t.description, output: t.output, state: t.state });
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

// Todo el trabajo vivo: transcript + lo que Herdr reporta de la terminal (records) + sus terminales hijas.
export function recolectarTrabajoVivo({ transcriptPath, terminal = null, ignorarCronDeleteDesde = null, ahora = Date.now() } = {}) {
  const base = extraerTranscript(transcriptPath, { ignorarCronDeleteDesde, ahora });
  const tasks = new Map(base.tasks.map(t => [t.id, { ...t }]));
  let hcChildren = [], hcOk = false;
  if (terminal) {
    const info = hcJsonSync(['get', terminal, '--json'], 4000);
    hcOk = info?.state === 'live';
    for (const [id, r] of Object.entries(info?.records ?? {})) {
      const t = tasks.get(id);
      if (activo(r)) tasks.set(id, { id, kind: esIdShell(id) ? 'bash' : 'subagent', agente: !esIdShell(id), output: null, ...t,
        description: t?.description || cleanOneLine(r.title ?? ''), state: r.state, visto: true });
      else if (r?.state === 'done' && t) t.state = 'done';     // la sesión nueva puede leer su salida
    }
    hcChildren = (hcJsonSync(['ls', '--json'], 4000)?.terminals ?? [])
      .filter(x => x.state === 'live' && x.parent === terminal)
      .map(x => ({ address: x.address, name: x.name ?? null, cwd: x.cwd ?? null, state: 'live', agente: esHijaAgente(x) }));
  }
  return { tasks: [...tasks.values()], hcChildren, crons: base.crons, wakeups: base.wakeups, hcOk };
}

// Agentes que siguen trabajando para esta sesión. En Herdr manda lo que reporta la terminal: un subagente que solo está en el
// transcript (p. ej. murió al cerrar y reanudar la sesión) no cuenta, salvo el primer minuto, mientras Herdr lo registra.
export function agentesVivos({ transcriptPath, terminal = null, ahora = Date.now() }) {
  const v = recolectarTrabajoVivo({ transcriptPath, terminal, ahora });
  return [
    ...v.tasks.filter(t => t.agente && t.state !== 'done' && (t.visto || !v.hcOk || ahora - t.desde < 60e3)),
    ...v.hcChildren.filter(h => h.agente).map(h => ({ id: h.address, kind: 'hc', description: h.name ?? '' })),
  ];
}

// Convierte el trabajo vivo en instrucciones para la sesión limpia ('' si no hay nada que retomar).
export function formatearContextoRelevo(m) {
  if (!m.crons?.length && !m.wakeups?.length && !m.hcChildren?.length && !m.tasks?.length) return '';
  const lineas = [`[HARNESS — TRABAJO VIVO QUE DEJÓ LA SESIÓN ${String(m.from ?? '?').slice(0, 8)}]`];

  if (m.crons?.length) {
    lineas.push('', '### Revisiones programadas (CronCreate) — RECREAR PRIMERO');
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
    lineas.push('', '### Terminales hijas de Herdr vivas (siguen siendo hijas de esta terminal; `hc read <dir>`, `hc wait <dir>`)');
    for (const h of m.hcChildren) lineas.push(`- ${h.address}${h.name ? ` (${h.name})` : ''}${h.cwd ? ` cwd=${h.cwd}` : ''}`);
  }

  if (m.tasks?.length) {
    lineas.push('', m.aviso ?? '### Tareas en segundo plano que siguen corriendo');
    for (const t of m.tasks) lineas.push(`- ${tipoLabel(t.kind)} ${t.id}${t.description ? ` — ${t.description}` : ''}${t.output ? ` -> ${t.output}` : ''}`);
  }

  return lineas.join('\n');
}
