# harness

Plugin de Claude Code con dos reglas y la skill `orquestador-agentes`:

1. **Una autocompactación por sesión (global, siempre activa).** La primera autocompactación pasa normal. La siguiente vez que la sesión llega al tope (`HARNESS_HANDOFF_AT`, por defecto la ventana entera: 250k con `CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000`), el agente escribe un handoff en archivo y la conversación se limpia con `/clear`; la sesión limpia arranca leyendo ese handoff.
2. **Tope con handoff a otra sesión (opcional, por sesión con `/harness:activar`).** Al llegar al tope el agente hace commit, escribe `HANDOFF.md` y se detiene, y se abre una sesión nueva que arranca sola leyendo el handoff.

## Instalar (una vez por máquina)
```
claude plugin marketplace add cesar32777/claude-harness
claude plugin install harness@smartshops-harness
```
Para que se actualice solo: `/plugin` → Marketplaces → `smartshops-harness` → *Enable auto-update*.
Requiere Node y git. Fuera de Herdr, la regla 2 usa Windows Terminal (`wt.exe`). El CLI `claude` debe ser ≥ 2.1.280 para usar los modelos 5.5.

## Actualizar (en cada máquina, después de cada push)
Hacer push no actualiza nada: cada máquina se queda con la versión que instaló hasta que corre:
```
claude plugin marketplace update smartshops-harness
claude plugin update harness@smartshops-harness
```
Luego reinicia las sesiones abiertas; las que ya estaban corriendo siguen con los hooks viejos.
Para ver qué versión está instalada: `grep -A3 '"harness@smartshops-harness"' ~/.claude/plugins/installed_plugins.json`.

Señal de una máquina desactualizada (caso del 29-nov-2026, PC con 0.3.0 mientras el repo iba en 0.4.0): dentro de Herdr el agente pide "Escribe /clear y luego sigue" en vez de decir que Herdr limpiará solo, y `compacta.log` no tiene líneas `lanza herdr-clear` después de `pide handoff`.

Variables (en `~/.claude/settings.json` → `env`):
```json
{ "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "283000", "HARNESS_HANDOFF_AT": "250000" }
```

## Dentro de Herdr
Si la sesión corre en una terminal de Herdr (variable `HC_TERMINAL_ID`):
- **Regla 1:** el `/clear` y el `sigue` los manda el plugin solo (hook `Stop` + `hc send`), cuando la terminal queda libre 3 s seguidos: `status` en `idle`/`done` (nunca con un permiso abierto), ningún `records` en `working`/`blocked` (subagentes, Bash o Monitor de fondo) y ninguna terminal hija viva en `hc ls --json` (agentes Neon lanzados con `hc run --bg`, que no ponen al padre en `working`). Espera sin tope de tiempo lo que tarden esas tareas; el motivo de la espera queda en `compacta.log`. Hay un solo proceso por terminal (`~/.claude/harness/herdr-clear/<terminal>.pid`): si se lanza otro, el anterior se retira. Deja el prompt vacío mientras espera: con texto escrito, `/clear` podría quedar pegado a ese texto (sin probar). Si mientras tanto haces `/clear` a mano, no teclea nada. Sin Herdr hay que escribirlos a mano.
- **Regla 2:** la sesión nueva se abre en una tab del mismo space (`herdr-app do tab.new`) en vez de una ventana de Windows Terminal. Si Herdr falla, cae a `wt.exe`.

## En la app de escritorio (pestaña Code)
- **Regla 1, automática (cualquier modo menos Auto, p. ej. "Aceptar ediciones"):** el agente abre con `start_session` una sesión "Continúa: …" que recibe el handoff como prompt y arranca trabajando sola. El permiso lo da el plugin (hook `PreToolUse`), solo cuando el harness pidió el handoff en esa sesión: no hay que tocar `settings.json`. La sesión vieja no se archiva y queda abierta con el enlace; cuando la nueva termina un turno, la app le manda un aviso que la reanudaría, y el plugin lo bloquea (`UserPromptSubmit`) para que no vuelva a procesar: se ve como "Un hook bloqueó tu prompt". No se archiva porque la app pide confirmación en cada `archive_session` fuera de modo auto (aunque un hook lo apruebe) y archiva también las sesiones laterales que ya terminaron. Probado el 4-dic-2026.
- **Turnos que abre un aviso automático:** la app no deja abrir sesiones (`start_session` con `user_asked`) en un turno que empezó con el fin de una tarea de fondo, un cron o el mensaje de otra sesión ("Start sessions only on the user's own words"). Es una regla de la app; el plugin no la salta. En ese caso el agente deja `HANDOFF.md` y propone la sesión como tarjeta (`own_initiative`) que se arranca con un clic; el pendiente sigue vivo por si se descarta. Con el orquestador, la skill `orquestador-agentes` (§4.1) corre los workers en primer plano dentro del turno del usuario, para que el relevo caiga en un turno que sí puede abrir la sesión. Probado el 4-dic-2026.
- **Trabajo en segundo plano:** si al pasar el trabajo quedan tareas de fondo vivas (`Async agent launched` / `Command running in background` / `Monitor started` sin `<task-notification>` con status terminal), `PreToolUse` deja pasar `start_session` y le agrega al prompt la lista con la ruta de cada archivo de salida (`updatedInput`). No se espera: el aviso abriría un turno automático, y esperar dentro del turno se colgó en la prueba. Tras el relevo, la sesión vieja bloquea cualquier aviso automático (`<task-notification>`, `<system-reminder>`). Con `/clear` (Auto o CLI), la sesión limpia recibe la misma lista junto al handoff; en la CLI los avisos de esas tareas le llegan a ella.
- **Regla 1 en modo Auto:** el clasificador rechaza `start_session` y `clear_session`, incluso con permiso en `settings.json` (probado el 4-dic-2026); el plugin no aprueba nada en ese modo. El agente escribe `HANDOFF.md` y pide escribir `/clear` y luego `sigue`. El handoff entra con ese primer mensaje (hook `UserPromptSubmit`). En la app, el transcript de la sesión limpia no existe en disco hasta que termina ese hook, así que no se sabe de qué sesión viene: lo recibe la primera sesión nueva de la carpeta cuyo primer mensaje sea `sigue` (o `continúa`). Si el primer mensaje es otro, lo recibe el segundo, ya comprobando que viene del `/clear`.
- **Regla 2:** abre la sesión nueva en Windows Terminal (CLI), no dentro de la app.

## Skill orquestador-agentes
Viene en el plugin (`skills/orquestador-agentes/SKILL.md`): la sesión hace de Manager, despacha subagentes, integra y verifica, y retoma desde `.orchestrator/task.md`. Se activa sola: basta con pedir en el chat varios agentes, subagentes, workers o trabajo en paralelo; el hook `hooks/agentes.mjs` (UserPromptSubmit) le ordena al modelo cargar la skill antes de cualquier otra herramienta (sin el hook no la cargaba). El Manager es el modelo frontera de la sesión (Fable u Opus) y los workers son solo Opus (`Agent`) y Gemini 4 Neon (`agy`); sin Antigravity, las tareas de Neon pasan a Opus `low`. También se puede lanzar a mano con `/harness:orquestador-agentes <objetivo>`. Depende de la regla 1 para el tope y el handoff; en la app de escritorio corre los workers en primer plano dentro del turno del usuario (§4.1) para que el relevo sea automático. Los agentes Neon solo aplican con Antigravity (`~/.gemini/bin/agy.exe`).
Para leerla por ruta (p. ej. desde un `AGENTS.md`): `~/.claude/plugins/marketplaces/smartshops-harness/skills/orquestador-agentes/SKILL.md`, que se actualiza con `claude plugin marketplace update smartshops-harness`. Antes vivía en el repo personal de skills; esta es la única copia.

## Activar la regla 2 en una sesión
El tope no hace nada hasta que lo activas, y solo en la sesión que elijas. Dentro de un repo git, abre la sesión y escribe:
```
claude --model claude-opus-5-5 --effort high
/harness:activar                      (opcional: --limit 250000 --max-gen 5)
```
Guarda el ID de esa sesión en `.claude/harness.local.json`; otras sesiones en la misma carpeta no se ven afectadas. En cada handoff la sesión nueva se abre con un `--session-id` fijo y solo ella hereda el turno. Configuración opcional en ese archivo (valores por defecto):
```json
{ "limit": 250000, "maxGen": 5, "model": "claude-opus-5-5", "effort": "high" }
```
Sin `model`, la sesión nueva usa el modelo de la última respuesta de la anterior (Opus si no lo encuentra). `effort` no se hereda.

## Frenos (regla 2)
- **Tope de generaciones** (`maxGen`): al llegar, detiene la sesión sin abrir otra.
- **Sin avance:** si una sesión llega al tope sin ningún commit nuevo, se detiene sin abrir otra.
- **Apagado:** borrar o renombrar `.claude/harness.local.json`.

Tras un freno, el estado queda con `"halted"` y el plugin no actúa hasta volver a correr `/harness:activar`.

## Prueba antes de publicar (cada versión)
Ninguna versión se publica sin pasar estos casos en la CLI y en la app de escritorio (pestaña Code). Al publicar, se anota abajo la versión, la fecha y lo que no se pudo probar.
1. **Tests:** `node --test tests/` pasa (incluye `relevo-sin-perdidas.test.mjs`).
2. **`/harness:activar` a mitad de una tarea:** responde en una línea con el aviso de que el orquestador está incluido y sigue con la tarea en el mismo turno (CLI y app).
3. **Regla 1 en modo normal:** al llegar al tope por segunda vez se escribe el handoff y la sesión sigue en limpio (CLI: `/clear`; app: sesión "Continúa: …").
4. **Regla 1 en modo Auto (app):** el agente deja `HANDOFF.md` y pide `/clear` y `sigue`; la sesión limpia recibe el handoff.
5. **Orquestador:** pedir «despliega varios agentes» en el chat carga la skill sola, despacha al menos un worker Opus y uno Neon y retoma desde `.orchestrator/task.md`.

Registro:
- 0.10.0 (18-dic-2026): 1 en CLI (`relevo-sin-perdidas` da timeout si corre en paralelo con las otras; sola pasa 3 de 3); 5 parcial en CLI: con `claude -p` la primera herramienta fue `Skill harness:orquestador-agentes` (sin despachar workers). Neon por `agy -p --model gemini-4-neon --effort medium` responde. Pendiente: 2 a 4, y 5 completo en CLI y app.
- 0.8.5 (10-dic-2026): 1 en CLI; 2 en CLI solo sin tarea en curso (`claude -p`). Pendiente: 2 con tarea en curso (CLI y app), 3 a 5 en CLI y en la app.
## Registros y pruebas
- Regla 1: `~/.claude/harness/compacta.log`; pendientes en `~/.claude/harness/pending/`, handoffs consumidos en `~/.claude/harness/handoffs/`.
- Regla 2: `.claude/harness.log` en el repo. `HARNESS_DRY_RUN=1` registra el comando sin abrir nada.
- Tests sin tocar Herdr real: `node --test tests/`.

---
