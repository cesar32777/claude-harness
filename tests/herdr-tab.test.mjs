// Prueba del handoff a Herdr con hc/herdr-app falsos. Uso: node herdr-tab.test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'contexto.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-test-'));
const fakeHc = path.join(tmp, 'hc.mjs'), fakeApp = path.join(tmp, 'app.mjs'), calls = path.join(tmp, 'calls.log');
fs.writeFileSync(fakeHc, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(calls)}, 'hc ' + JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'get') console.log(process.env.FAKE_NOSPACE ? '{"labels":{}}' : '{"labels":{"herdr.space":"spTEST"}}');`);
fs.writeFileSync(fakeApp, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(calls)}, 'herdr-app ' + JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.FAKE_FAIL) { console.error('boom'); process.exit(1); } console.log('{"ok":true}');`);
// wt.exe falso (copia de node.exe) para que el fallback real no abra ventanas
const binDir = path.join(tmp, 'bin'); fs.mkdirSync(binDir); fs.copyFileSync(process.execPath, path.join(binDir, 'wt.exe'));
let fails = 0; const check = (n, c) => { console.log((c ? 'OK   ' : 'FAIL ') + n); if (!c) fails++; };

function caso(env, { model, cfgModel, extra } = {}) {
  const cwd = fs.mkdtempSync(path.join(tmp, 'w-')); fs.mkdirSync(path.join(cwd, '.claude'));
  const sid = 'aaaaaaaa-1111-2222-3333-444444444444', tr = path.join(cwd, 't.jsonl');
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { model, usage: { input_tokens: 999999 } } }) + '\n'
    + JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 999999 } } }) + '\n');
  fs.writeFileSync(path.join(cwd, '.claude', 'harness.local.json'), JSON.stringify({ session: sid, gen: 1, maxGen: 5, requestedAt: Date.now() - 60000, limit: 1000, model: cfgModel }));
  fs.writeFileSync(path.join(cwd, 'HANDOFF.md'), 'x');
  fs.rmSync(calls, { force: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  const e = { ...process.env, [pathKey]: binDir + path.delimiter + process.env[pathKey],
    HARNESS_HC: JSON.stringify(['node', fakeHc]), HARNESS_HERDR_APP: JSON.stringify(['node', fakeApp]), ...env };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  const r = spawnSync('node', [hook], { input: JSON.stringify({ cwd, session_id: sid, transcript_path: tr, ...extra }), env: e, encoding: 'utf8' });
  const rd = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const o = { cwd, stdout: r.stdout, calls: rd(calls), log: rd(path.join(cwd, '.claude', 'harness.log')) };
  console.log('--- calls:\n' + o.calls + '--- log:\n' + o.log); return o;
}

console.log('(a) herdr OK'); let o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: undefined });
check('hc get tTEST --json', o.calls.includes('hc ["get","tTEST","--json"]'));
const line = o.calls.split('\n').find(l => l.startsWith('herdr-app ')) ?? '';
const a = line ? JSON.parse(line.slice(10)) : [];
check('herdr-app do tab.new --space spTEST --folder cwd', a[0] === 'do' && a[1] === 'tab.new' && a[a.indexOf('--space') + 1] === 'spTEST' && a[a.indexOf('--folder') + 1] === o.cwd);
check('--argv con --session-id', JSON.parse(a[a.indexOf('--argv') + 1] ?? '[]').includes('--session-id'));
check('sin --task', !a.includes('--task'));
check('hook devolvió continue:false', o.stdout.includes('"continue":false'));

console.log('(b) sin HC_TERMINAL_ID + dry-run'); o = caso({ HC_TERMINAL_ID: undefined, HARNESS_DRY_RUN: '1' });
check('log con wt dry-run', o.log.includes('(dry-run) abriria: claude --session-id'));
check('sin llamadas a herdr-app', !o.calls.includes('herdr-app'));

console.log('(c) herdr-app sale 1 (sin dry-run; wt.exe falso en PATH) -> wt'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: undefined, FAKE_FAIL: '1' });
check('herdr-app llamado', o.calls.includes('herdr-app'));
check('log: herdr falló, uso wt.exe', o.log.includes('herdr falló') && o.log.includes('uso wt.exe'));
check('el hook siguió (handoff completado)', o.log.includes('handoff escrito'));

console.log('(c2) sin herdr.space + dry-run -> wt dry-run'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: '1', FAKE_NOSPACE: '1' });
check('log wt dry-run tras fallo', o.log.includes('herdr falló') && o.log.includes('(dry-run) abriria: claude'));
check('sin llamadas a herdr-app', !o.calls.includes('herdr-app'));

console.log('(d) herdr dry-run'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: '1' });
check('log herdr-app dry-run, sin ejecutarlo', o.log.includes('(dry-run) herdr-app ["do","tab.new"') && !o.calls.includes('herdr-app'));

console.log('(e) modelo heredado del transcript'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: '1' }, { model: 'claude-opus-5-5' });
const argvOf = o => { const l = o.log.split('\n').find(x => x.includes('(dry-run) herdr-app')) ?? ''; const a = JSON.parse(l.slice(l.indexOf('['))); return JSON.parse(a[a.indexOf('--argv') + 1]); };
let v = argvOf(o); check('--model claude-opus-5-5 (ignora <synthetic>)', v[v.indexOf('--model') + 1] === 'claude-opus-5-5');
console.log('(f) model del archivo gana'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: '1' }, { model: 'claude-opus-5-5', cfgModel: 'claude-haiku-5-5' });
v = argvOf(o); check('--model claude-haiku-5-5', v[v.indexOf('--model') + 1] === 'claude-haiku-5-5');
console.log('(g) sin modelo en transcript -> opus'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: '1' });
v = argvOf(o); check('--model claude-opus-5-5', v[v.indexOf('--model') + 1] === 'claude-opus-5-5');
console.log('(h) wt dry-run hereda'); o = caso({ HC_TERMINAL_ID: undefined, HARNESS_DRY_RUN: '1' }, { model: 'claude-opus-5-5' });
check('log wt con --model claude-opus-5-5', o.log.includes('--model claude-opus-5-5'));
console.log('(i) subagente (agent_id) -> el hook no hace nada'); o = caso({ HC_TERMINAL_ID: 'tTEST', HARNESS_DRY_RUN: '1' }, { extra: { agent_id: 'a123', agent_type: 'general-purpose' } });
check('sin salida, sin log, sin llamadas', o.stdout === '' && o.log === '' && o.calls === '');
check('estado intacto (gen 1)', JSON.parse(fs.readFileSync(path.join(o.cwd, '.claude', 'harness.local.json'), 'utf8')).gen === 1);

fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
