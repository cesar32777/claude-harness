// Vigía suelto de relevo (lanzado por contexto.mjs tras tab.new cuando queda trabajo vivo en la terminal vieja).
// Uso: node lib/vigia.mjs <oldTerm> <newTerm> <manifestPath>
// 1. Vigila records de oldTerm y hcChildren del manifiesto.
// 2. Cuando cada tarea o hijo hc termina, avisa a newTerm (siguiendo la cadena harness.relevada_a si hubo otro relevo).
// 3. Cuando todo el trabajo vivo termina, quita la etiqueta harness.trabajo_vivo de oldTerm y sale.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hcAsync, hcJsonAsync, LABEL_LIVE, LABEL_HANDED_TO } from './trabajo-vivo.mjs';

const DIR = path.join(os.homedir(), '.claude', 'harness');
const LOG = path.join(DIR, 'vigia.log');
const log = m => { try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
const espera = ms => new Promise(r => setTimeout(r, ms));
const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJsonAtomic = (p, o) => {
  try {
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
    fs.renameSync(tmp, p);
  } catch {
    try { fs.writeFileSync(p, JSON.stringify(o, null, 2)); } catch {}
  }
};

// Sigue la cadena de etiquetas harness.relevada_a si la terminal destino también fue relevada (gen 2 -> gen 3...).
async function resolverDestino(inicial) {
  let cur = inicial;
  const vistos = new Set();
  for (let i = 0; i < 8 && cur && !vistos.has(cur); i++) {
    vistos.add(cur);
    const info = await hcJsonAsync(['get', cur, '--json'], 5000);
    if (!info) return null;
    const sig = info.labels?.[LABEL_HANDED_TO];
    if (sig && sig !== cur) {
      const sigInfo = await hcJsonAsync(['get', sig, '--json'], 5000);
      if (sigInfo?.state === 'live') { cur = sig; continue; }
    }
    return info.state === 'live' ? cur : null;
  }
  return null;
}

export async function vigilar(oldTerm, newTerm, manifestPath) {
  const L = m => log(`vigia ${oldTerm}->${newTerm}: ${m}`);
  const pollMs = Math.max(50, Number(process.env.HARNESS_VIGIA_MS) || 5000);
  const maxMs = Math.max(5000, Number(process.env.HARNESS_VIGIA_MAX_MS) || 12 * 3600e3);
  const lock = path.join(DIR, 'vigia', `${oldTerm}.pid`);
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, String(process.pid)); } catch {}
  const relevado = () => { try { return fs.readFileSync(lock, 'utf8').trim() !== String(process.pid); } catch { return false; } };

  const avisados = new Set();
  const ausencias = new Map(); // id -> conteo consecutivo de polls sin estar working/blocked
  const inicio = Date.now();
  L(`inicio manifest=${manifestPath} poll=${pollMs}ms`);

  try {
    for (; Date.now() - inicio < maxMs; await espera(pollMs)) {
      if (relevado()) { L('relevado por otro vigía; salgo'); return; }
      const m = readJson(manifestPath);
      if (!m) { L('sin manifiesto; limpio etiqueta y salgo'); break; }

      const tasks = Array.isArray(m.tasks) ? m.tasks.filter(t => (t.fromTerminal ?? oldTerm) === oldTerm) : [];
      const hijos = Array.isArray(m.hcChildren) ? m.hcChildren : [];
      const pendientesTasks = tasks.filter(t => t.state !== 'done' && !t.notifiedAt && !avisados.has(`task:${t.id}`));
      const pendientesHijos = hijos.filter(h => h.state === 'live' && !h.notifiedAt && !avisados.has(`hc:${h.address}`));

      if (!pendientesTasks.length && !pendientesHijos.length) {
        L('todo el trabajo vivo terminó');
        break;
      }

      let cambio = false;
      const destino = await resolverDestino(newTerm);

      // 1. Revisar tasks en oldTerm
      if (pendientesTasks.length) {
        const oldInfo = await hcJsonAsync(['get', oldTerm, '--json'], 5000);
        if (oldInfo && oldInfo.state !== 'live') {
          for (const t of pendientesTasks) {
            t.state = 'done';
            t.notifiedAt = Date.now();
            avisados.add(`task:${t.id}`);
            cambio = true;
            if (destino) {
              const msg = `[harness relevo ${oldTerm}] La terminal origen terminó (${oldInfo.state}); ${t.kind} ${t.id}${t.description ? ` (${t.description})` : ''} dejó de correr.${t.output ? ` Revisar salida: ${t.output}` : ''}`;
              await hcAsync(['send', destino, msg], 10000);
              L(`aviso cierre origen -> ${destino} (${t.id})`);
            }
          }
        } else if (oldInfo) {
          const recs = oldInfo.records ?? {};
          for (const t of pendientesTasks) {
            const st = recs[t.id]?.state;
            const activo = st === 'working' || st === 'blocked';
            if (activo) {
              ausencias.set(t.id, 0);
              continue;
            }
            // Si reporta 'done' avisamos de inmediato; si desapareció de records esperamos 2 polls seguidos
            const c = st === 'done' ? 2 : (ausencias.get(t.id) ?? 0) + 1;
            ausencias.set(t.id, c);
            if (c < 2) continue;

            t.state = 'done';
            t.notifiedAt = Date.now();
            avisados.add(`task:${t.id}`);
            cambio = true;
            if (destino) {
              const msg = `[harness relevo ${oldTerm}] Terminó ${t.kind} ${t.id}${t.description ? ` (${t.description})` : ''}.${t.output ? ` Salida: ${t.output}` : ''}`;
              await hcAsync(['send', destino, msg], 10000);
              L(`aviso task -> ${destino} (${t.id})`);
            }
          }
        }
      }

      // 2. Revisar terminales hijas hc
      if (pendientesHijos.length) {
        const lsAll = await hcJsonAsync(['ls', '--all', '--json'], 5000) ?? await hcJsonAsync(['ls', '--json'], 5000);
        const byAddr = new Map((lsAll?.terminals ?? []).map(x => [x.address, x]));
        for (const h of pendientesHijos) {
          const cur = byAddr.get(h.address);
          if (cur && cur.state === 'live') continue;
          const detail = cur ?? await hcJsonAsync(['get', h.address, '--json'], 3000);
          if (detail?.state === 'live') continue;
          h.state = detail?.state ?? 'finished';
          if (detail?.exit_code !== undefined) h.exit_code = detail.exit_code;
          h.notifiedAt = Date.now();
          avisados.add(`hc:${h.address}`);
          cambio = true;
          if (destino) {
            const code = h.exit_code ?? '?';
            const msg = `[harness relevo ${oldTerm}] Terminó terminal hc ${h.address}${h.name ? ` (${h.name})` : ''} exit_code=${code}. Leer: hc read ${h.address}`;
            await hcAsync(['send', destino, msg], 10000);
            L(`aviso hc -> ${destino} (${h.address} code=${code})`);
          }
        }
      }

      if (cambio) writeJsonAtomic(manifestPath, m);
    }

    // Limpiar etiqueta de protección en oldTerm cuando ya no queda trabajo vivo (o venció el vigía)
    if (!relevado()) {
      await hcAsync(['label', oldTerm, `${LABEL_LIVE}=`], 5000);
      L(`limpiada etiqueta ${LABEL_LIVE} en ${oldTerm}`);
    }
  } catch (e) {
    L(`error: ${e?.message}`);
  } finally {
    if (!relevado()) try { fs.rmSync(lock, { force: true }); } catch {}
  }
}

if (process.argv[2] && process.argv[3] && process.argv[4]) {
  vigilar(process.argv[2], process.argv[3], process.argv[4]);
}
