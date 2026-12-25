# harness

Plugin de Claude Code con una regla de contexto, siempre activa, y la skill `orquestador-agentes`.

La primera autocompactación de cada sesión pasa normal. Después, al llegar al tope (`HARNESS_HANDOFF_AT`; por defecto la ventana entera, 250k con `CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000`):

- **Con agentes trabajando** (subagentes `Agent` o agentes de CLI como Neon), la sesión se compacta y sigue, las veces que haga falta. No se pide relevo: el resultado de cada agente llega a la misma sesión.
- **Sin agentes,** escribe su handoff y sigue en limpio con `/clear` en la misma pestaña. Los comandos de Shell, los Monitor y los servidores no frenan el relevo: `/clear` los deja corriendo y su aviso de fin llega a la sesión limpia.

**Handoff por sesión:** `docs/handoffs/sesiones/<fecha>-<8 letras de la sesión>.md`, en la raíz del proyecto. Varias sesiones en la misma carpeta no se pisan. La carpeta se excluye en `.git/info/exclude`, sin tocar el `.gitignore`. Ya no se usa `HANDOFF.md` en la raíz. El archivo se conserva después de usarse.

## Instalar (una vez por máquina)
```
claude plugin marketplace add cesar32777/claude-harness
claude plugin install harness@smartshops-harness
```
Para que se actualice solo: `/plugin` → Marketplaces → `smartshops-harness` → *Enable auto-update*.
Requiere Node y git. El CLI `claude` debe ser ≥ 2.1.280 para usar los modelos 5.5.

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
`HARNESS_OFF=1` apaga el plugin.

## Dentro de Herdr
Si la sesión corre en una terminal de Herdr (variable `HC_TERMINAL_ID`), el plugin teclea solo el `/clear` y el `sigue` (hook `Stop` + `hc send`):
- **Cuándo:** cuando la terminal lleva 3 s libre: turno terminado, sin un permiso abierto, sin subagentes en `records` y sin agentes en terminales hijas. Con un Shell vivo, Herdr sigue diciendo `working` aunque el turno haya terminado; en ese caso decide lo que anotaron los hooks. El motivo de la espera queda en `compacta.log`.
- **Si falla:** reintenta una vez. Si tampoco funciona, muestra un aviso de Windows que dice en qué terminal escribir `/clear` y `sigue`.
- **Si aparecen agentes después de pedir el handoff:** el relevo se cancela y se vuelve a pedir cuando terminen.
- **Si el turno termina sin handoff escrito:** se le recuerda una vez.
- **Un solo proceso por terminal** (`~/.claude/harness/herdr-clear/<terminal>.pid`): si se lanza otro, el anterior se retira. Si haces `/clear` a mano, no teclea nada.

Sin Herdr hay que escribir `/clear` y `sigue` a mano. Si varias sesiones de la carpeta están esperando y no se sabe de cuál viene la limpia, el agente pregunta cuál continúa.

## En la app de escritorio (pestaña Code)
- **Relevo automático (cualquier modo menos Auto, p. ej. "Aceptar ediciones"):** el agente abre con `start_session` una sesión "Continúa: …" que recibe el handoff como prompt y arranca trabajando sola. El permiso lo da el plugin (hook `PreToolUse`), solo cuando el harness pidió el handoff en esa sesión: no hay que tocar `settings.json`. La sesión vieja no se archiva y queda abierta con el enlace; cuando la nueva termina un turno, la app le manda un aviso que la reanudaría, y el plugin lo bloquea (`UserPromptSubmit`) para que no vuelva a procesar: se ve como "Un hook bloqueó tu prompt". No se archiva porque la app pide confirmación en cada `archive_session` fuera de modo auto (aunque un hook lo apruebe) y archiva también las sesiones laterales que ya terminaron. Probado el 4-dic-2026.
- **Turnos que abre un aviso automático:** la app no deja abrir sesiones (`start_session` con `user_asked`) en un turno que empezó con el fin de una tarea de fondo, un cron o el mensaje de otra sesión ("Start sessions only on the user's own words"). Es una regla de la app; el plugin no la salta. En ese caso el agente escribe el handoff en su archivo y propone la sesión como tarjeta (`own_initiative`) que se arranca con un clic; el pendiente sigue vivo por si se descarta. Con el orquestador, la skill `orquestador-agentes` (§4.1) corre los workers en primer plano dentro del turno del usuario, para que el relevo caiga en un turno que sí puede abrir la sesión. Probado el 4-dic-2026.
- **Trabajo en segundo plano:** si al pasar el trabajo quedan tareas de fondo vivas (`Async agent launched` / `Command running in background` / `Monitor started` sin `<task-notification>` con status terminal), `PreToolUse` deja pasar `start_session` y le agrega al prompt la lista con la ruta de cada archivo de salida (`updatedInput`). No se espera: el aviso abriría un turno automático, y esperar dentro del turno se colgó en la prueba. Tras el relevo, la sesión vieja bloquea cualquier aviso automático (`<task-notification>`, `<system-reminder>`). Con `/clear` (Auto o CLI), la sesión limpia recibe la misma lista junto al handoff; en la CLI los avisos de esas tareas le llegan a ella.
- **En modo Auto:** el clasificador rechaza `start_session` y `clear_session`, incluso con permiso en `settings.json` (probado el 4-dic-2026); el plugin no aprueba nada en ese modo. El agente escribe el handoff en su archivo y pide escribir `/clear` y luego `sigue`. El handoff entra con ese primer mensaje (hook `UserPromptSubmit`). En la app, el transcript de la sesión limpia no existe en disco hasta que termina ese hook, así que no se sabe de qué sesión viene: lo recibe la primera sesión nueva de la carpeta cuyo primer mensaje sea `sigue` (o `continúa`). Si el primer mensaje es otro, lo recibe el segundo, ya comprobando que viene del `/clear`.

## Skill orquestador-agentes
Viene en el plugin (`skills/orquestador-agentes/SKILL.md`): la sesión hace de Manager, despacha subagentes, integra y verifica, y retoma desde `.orchestrator/task.md`. El Manager solo delega y revisa, para de inmediato al agente que el usuario pida parar, y las tareas que cambian otro proyecto las abre en una sesión nueva en su workspace de Herdr (§3.2). Se activa sola: basta con pedir en el chat varios agentes, subagentes, workers o trabajo en paralelo; el hook `hooks/agentes.mjs` (UserPromptSubmit) le ordena al modelo cargar la skill antes de cualquier otra herramienta (sin el hook no la cargaba). El Manager es el modelo frontera de la sesión (Fable u Opus) y los workers son solo Opus (`Agent`) y Gemini 4 Neon (`agy`); sin Antigravity, las tareas de Neon pasan a Opus `low`. También se puede lanzar a mano con `/harness:orquestador-agentes <objetivo>`. Depende de la regla de contexto para el tope y el handoff; en la app de escritorio corre los workers en primer plano dentro del turno del usuario (§4.1) para que el relevo sea automático. Los agentes Neon solo aplican con Antigravity (`~/.gemini/bin/agy.exe`).
Para leerla por ruta (p. ej. desde un `AGENTS.md`): `~/.claude/plugins/marketplaces/smartshops-harness/skills/orquestador-agentes/SKILL.md`, que se actualiza con `claude plugin marketplace update smartshops-harness`. Antes vivía en el repo personal de skills; esta es la única copia.

`/harness:activar` pone a la sesión como Manager sin lanzar nada. La regla de contexto no necesita activarse.

## Prueba antes de publicar (cada versión)
Ninguna versión se publica sin pasar estos casos en la CLI y en la app de escritorio (pestaña Code). Al publicar, se anota abajo la versión, la fecha y lo que no se pudo probar.
1. **Tests:** `node --test tests/` pasa. Si la máquina está muy cargada, los plazos de `herdr-clear` pueden vencer: repetir sin carga antes de darlo por fallo.
2. **Relevo en Herdr con un Shell vivo:** se escribe el handoff, se limpia la misma pestaña, retoma sola y el Shell sigue corriendo.
3. **Tope con un subagente vivo:** la sesión se compacta, sigue y recibe el resultado del subagente.
4. **Fallo del relevo en Herdr:** tras dos intentos aparece el aviso de Windows.
5. **App, modo normal:** al llegar al tope se abre la sesión "Continúa: …" y trabaja sola.
6. **App, modo Auto:** el agente escribe su handoff y pide `/clear` y `sigue`; la sesión limpia lo recibe.
7. **Orquestador:** pedir «despliega varios agentes» en el chat carga la skill sola, manda cada tarea a quien diga la tabla de §3 de la skill (si todas son chicas, todas a Neon) y retoma desde `.orchestrator/task.md`.

Registro:
- 0.12.1 (24-dic-2026): 1 (29 de 29; en otra corrida falló un caso de `herdr-clear`, que repetido solo pasó 12 de 12). Un Manager real con la 0.12.0 aplicó las tres reglas en Herdr (delegó una edición de una línea, paró agentes Neon y Opus, y abrió la sesión en otro proyecto, que editó el archivo) y sin Herdr dejó el encargo. Con `agy` 1.6.4 real: el nombre `neon-<terminal>-t<id>` pasa y con mayúsculas falla; `estado.log` dentro de `--cwd` se escribe, también en una consulta que lee otro proyecto; fuera de `--cwd` la consola falla, y la herramienta de archivos falló una vez y escribió otra. El patch de un worktree sale sin `estado.log`. Pendiente: 2 a 6 en esta versión (la app incluida), aceptar «Trust this folder?» y seguir, y que un Manager real aplique los cambios de la 0.12.1.
- 0.12.0 (24-dic-2026): 1 (29 de 29); regla de tareas de otro proyecto (§3.2 de la skill) en Herdr: con `tab.new` la sesión nueva leyó el encargo y contestó; con `space.new` abre, pero se detiene en «Trust this folder?». Pendiente: 2 a 7 en esta versión (la app incluida), que un Manager real aplique las tres reglas nuevas, un encargo real que edite archivos y el caso sin Herdr.
- 0.11.0 (23-dic-2026): 1 (29 de 29); 2 y 3 en Herdr con Haiku 5.5 y `--plugin-dir` (3: cinco autocompactaciones bloqueadas sin agentes y dos que pasaron con un subagente vivo); 4 con un `hc` falso, el aviso quedó en el centro de notificaciones. Pendiente: 5 y 6 en la app, 7, y el relevo con un agente Neon real.
- 0.10.0 (18-dic-2026): 1 en CLI (`relevo-sin-perdidas` da timeout si corre en paralelo con las otras; sola pasa 3 de 3); 5 parcial en CLI: con `claude -p` la primera herramienta fue `Skill harness:orquestador-agentes` (sin despachar workers). Neon por `agy -p --model gemini-4-neon --effort medium` responde. Pendiente: 2 a 4, y 5 completo en CLI y app.
- 0.8.5 (10-dic-2026): 1 en CLI; 2 en CLI solo sin tarea en curso (`claude -p`). Pendiente: 2 con tarea en curso (CLI y app), 3 a 5 en CLI y en la app.

## Registros y pruebas
- `~/.claude/harness/compacta.log`: qué decidió el plugin en cada sesión. Relevos pendientes en `~/.claude/harness/pending/<sesión>.json`.
- Tests sin tocar Herdr real: `node --test tests/`.

---
