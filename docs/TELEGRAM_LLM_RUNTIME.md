# Telegram y el agente LLM conversacional

## Qué cambia

La feature `agent_runtime` amplía la entrada compartida `handleAgentChat`. Con el modo `on`, el lenguaje libre pasa al LLM configurado en la aplicación con el historial reciente, el contexto de memoria de NOVAGENDA y las observaciones reales de las herramientas. El modelo decide un paso, la aplicación lo valida y ejecuta mediante el gate existente, y devuelve el resultado al modelo antes del siguiente paso.

Se conserva `llmComplete`, su proveedor, modelo, configuración, presupuestos y mecanismo de secretos. No hay otro bot, otra API key ni otro receptor de Telegram. Las rutas existentes —incluida `POST /api/telegram/webhook`— permanecen vigentes.

El protocolo interno es JSON con tres decisiones: `call`, `ask` y `answer`. Es compatible con el cliente textual actual; no introduce llamadas a herramientas nativas específicas de un proveedor. `call` solo admite el catálogo registrado y argumentos saneados. La aplicación ejecuta las acciones; una respuesta textual del modelo no produce una escritura.

## Estado de publicación y artefactos

Esta entrega se publica como rama y revisión. Publicarla **no** activa la feature en la instalación operativa.

- Rama: `fix/telegram-llm-dialogue`, con los dos commits de runtime sobre `main` `ec293fbdd2e44dd581b032aded8542d89a86b24c`: `1a1192b` («Add bounded conversational LLM runtime for Telegram») y `cd18d05` («Preserve current agents, validate runtime controls and isolate test fixtures»). La publicación añade un commit de documentación que solo toca este fichero.
- `main` no se modifica desde esta entrega y la rama publicada no se reescribe (`force-push` prohibido).
- Diff de la entrega `ec293fb..cd18d05`: 26 archivos, +2518/−92; árbol resultante `56568d1dd0ca41605dcd81f7ba81abe3d6aa9a92`.
- Pull request: [#1](https://github.com/hefarica/novagenda/pull/1), base `main`, cabeza `fix/telegram-llm-dialogue`.
- Artefactos de la entrega (ZIP `NOVAGENDA_Telegram_LLM_Implementacion.zip`, SHA-256 `6a82b9c1f78cbb6d0b985310c28f45edbc2fd37e140dafa5a0168e361f34175b`): `novagenda_telegram_llm.bundle`, `novagenda_telegram_llm.patch`, `SHA256SUMS.txt`, `PR_DESCRIPCION.txt`, `GUIA_ACTIVACION.md`, `GUIA_TECNICA.txt` y `RESULTADOS_PRUEBAS.txt`. Los siete ficheros del `SHA256SUMS.txt` coinciden.

Si el remoto rechazara una publicación futura (por ejemplo `403`), los artefactos anteriores son la vía de entrega: no haga `force-push`, no escriba en `main` y documente el código exacto del rechazo. Para reproducir la entrega sin la rama publicada:

```bash
git bundle verify novagenda_telegram_llm.bundle
git fetch novagenda_telegram_llm.bundle refs/heads/fix/telegram-llm-dialogue:refs/heads/fix/telegram-llm-dialogue

# alternativa: aplicar el parche sobre la base declarada
git checkout -b fix/telegram-llm-dialogue ec293fb
git apply novagenda_telegram_llm.patch
```

El bundle y el parche producen el mismo árbol (`56568d1d…`): los 26 archivos del parche aplican sobre `ec293fb` sin rechazos.

## Ejemplos de conversación

| Mensaje | Comportamiento esperado |
| --- | --- |
| «¿Cómo está la agenda esta semana?» | Consultar `listar_semana` y explicar las citas de lunes a domingo en la zona horaria configurada. |
| «Si solo aparecen 3 filas de registro 2328 y 29.» | Usar el diálogo anterior para explicar los registros o pedir una aclaración puntual sobre las cifras. No devolver un menú de comandos. |
| «Agenda el comité el 2030-04-10 por 30 minutos.» → pregunta de hora → «A las 10:30.» | Completar el horario conservando la fecha de la petición anterior. |
| «Crea una tarea para revisar la factura y otra para llamar al proveedor.» | Ejecutar los pasos sucesivos y usar los IDs y resultados devueltos por las herramientas. |
| «PARA» | Reconocer la parada, descartar el pendiente de la conversación y detener nuevos pasos cuando la orden llegue al motor. Conservar historial y efectos ya completados. |

`listar_semana` consulta las citas registradas en `store.agenda`, excluye canceladas y usa fechas locales para los límites de la semana. No materializa rutinas futuras ni consulta directamente calendarios externos. `resumen_semana` conserva su función de evaluación de ejecución y P95. La falta de registros de métricas no demuestra que no haya habido actividad.

## Activación

La feature se entrega con **`defaultMode: off`**, según `CONTRATOS_CONGELADOS.md`. El código debe estar instalado en el proceso que ya atiende NOVAGENDA y Telegram antes de activar el modo. No arranque un segundo consumidor del mismo bot.

> **R1 corregido:** toda acción que escribe exige `evidenceText` con un fragmento literal del mensaje del usuario. Las observaciones de herramientas, resultados anteriores y suposiciones del modelo no son evidencia. Si no hay cita textual, el runtime pide aclaración y no ejecuta. Aun así, valide con su proveedor real antes de operar.

En una instalación autenticada, use los endpoints existentes:

```http
GET /api/features
GET /api/features/status

POST /api/features/agent_runtime
Content-Type: application/json

{"mode":"on"}
```

La petición debe conservar la sesión y la protección CSRF de la app. El cambio por API sigue la auditoría de features y ledger existente. Verifique que `effectiveMode` sea `on` y que no exista pausa individual/global ni kill switch. Si el entorno fija `FEATURE_AGENT_RUNTIME`, ese valor tiene prioridad sobre el modo guardado.

También se puede configurar el proceso existente con:

```dotenv
FEATURE_AGENT_RUNTIME=on
```

Reinicie ese mismo proceso para cargar un cambio de entorno. Use Integraciones → LLM para revisar la conexión que ya tiene; el runtime no selecciona un proveedor diferente.

| Modo | Efecto |
| --- | --- |
| `off` | Conserva el flujo anterior de interpretación, incluyendo `multi_agent` si está activado. |
| `shadow` | Conserva el flujo anterior y comprueba el contrato de entrada sin ejecutar el runtime ni llamar a otro modelo. No persiste el diagnóstico (ver R2). |
| `on` | El runtime recibe el lenguaje libre antes de las respuestas por expresiones y antes de `TeamOrchestrator`. Las herramientas y confirmaciones conservan los servicios existentes. |

El `shadow` de esta entrega **solo comprueba el contrato de entrada**: no ejecuta el runtime, no llama a otro modelo y no compara decisiones. Tampoco deja un diagnóstico consultable: `runShadow` apila en `shadowLog` únicamente cuando recibe una función `compare`, y este runtime no la pasa, de modo que `shadowLog()` queda vacío tras un turno en `shadow` (hallazgo R2). Las comparaciones de comportamiento se ejecutan con un proveedor local simulado en las pruebas. Esto no sustituye la validación del proveedor real antes del despliegue operativo.

## Confirmaciones, memoria y parada

El runtime invoca `executeIntent` mediante un callback interno. No llama directamente a `runTool` para omitir confirmaciones. Los cambios que requieren aprobación, las elecciones por conflicto y los envíos mediante Oficina mantienen sus controles. Una propuesta de envío se informa como propuesta; solo un resultado que confirma la ejecución permite afirmar que se envió.

Los pendientes guardan un checkpoint `pending.runtime`: objetivo, pasos, observaciones, acciones y huellas de modificaciones intentadas. Tras una confirmación, el resultado real vuelve al modelo y puede continuar el objetivo. Un pendiente de confirmación no autoriza por sí mismo su ejecución. Los argumentos corregidos vuelven a pasar por validación y gate.

Las peticiones de una conversación se serializan. `PARA`, `detente`, `no sigas` y otras formas inequívocas son controles locales; «para mañana» no lo es. Una parada aborta la llamada compatible y anula turnos que ya estaban en cola. El adaptador de polling actual procesa secuencialmente: la orden solo puede detener el motor cuando el transporte la entrega. No se promete interrupción instantánea de una operación externa en curso.

El plazo absoluto comienza al recibir `handleAgentChat`, incluyendo espera en cola. Se verifica antes de llamadas y efectos. La pausa de la feature se consulta durante el recorrido, de modo que apagarla mientras responde el modelo impide el siguiente paso y conserva un checkpoint reanudable. Los efectos terminados no se revierten automáticamente.

## Límites de esta entrega

- Ocho pasos de herramienta por recorrido de forma predeterminada; presupuesto de la entrada existente (22 segundos en el pipeline de canales y 25 segundos por defecto en el agente). Un recorrido puede terminar antes por límites del proveedor o consumo. Algunas herramientas heredadas usan su propio timeout y no aceptan aborto: una llamada ya iniciada puede prolongarse hasta ese timeout; el runtime impide los pasos posteriores al detectar el vencimiento.
- Historial y observaciones acotados. Los listados grandes pueden llegar resumidos con `truncated` u `omittedItems`; el modelo debe reconocer que son parciales.
- Deduplicación de modificaciones idénticas dentro del recorrido y sus reanudaciones. No equivale a idempotencia entre mensajes independientes ni a una transacción distribuida.
- Si el proveedor falla, el runtime explica el fallo y conserva los resultados verificados. No ejecuta un reemplazo automático que pueda duplicar efectos.
- En `dryRun`, las acciones de borrador de correo, respuesta, delegación y navegación devuelven una vista previa sin invocar servicios ni modificar sus datos. Un resultado `planned` es una simulación; no acredita una tarea, un borrador o un envío reales.
- Los trabajos de fondo y agentes que ya existen en NOVAGENDA se conservan. Este parche no añade una cola duradera al flujo entrante de Telegram ni garantiza que un lote de miles de elementos se complete dentro de un turno.
- No modifica el enrolamiento de Telegram, la separación de `from.id` y `chat.id` ni las listas de acceso. La configuración de acceso de la instalación sigue siendo aplicable.
- Usa las notas de voz que la entrada actual ya transcribe. No añade extracción de imágenes/PDF de Telegram ni modifica el carril de voz en tiempo real.
- El serializador de turnos, la interceptación de «PARA» y el plazo absoluto envuelven `handleAgentChat`, así que se aplican **también con la feature `off`**: el canal cambia de comportamiento aunque `agent_runtime` esté apagada. No hay watchdog de cola; un turno en cola puede vencer (`AGENT_DEADLINE`) antes de ejecutarse (hallazgo R4).
- La verificación necesita el árbol completo: `.dockerignore` excluye `tests/` y varias sondas de `scripts/` importan `tests/helpers/env.mjs`, por lo que `npm test` no completa dentro de la imagen. Ejecute los gates en el checkout del host (hallazgo R3).

## Hallazgos conocidos de la revisión independiente

R1 quedó corregido; R2–R4 condicionan la activación operativa.

| ID | Severidad | Hallazgo | Efecto | Condición antes de `on` |
| --- | --- | --- | --- | --- |
| R1 | resuelto | El runtime exige ahora `evidenceText` literal del usuario para toda acción mutadora; las observaciones, resultados y suposiciones no son evidencia. La mutación sin cita se rechaza antes de llegar al escritor. | El modelo no puede crear una tarea desde una observación de herramienta. | Validar con el proveedor real y conservar los tests de evidencia. |
| R2 | baja | `shadow` no registra `shadowLog`: `runShadow` solo apila la entrada cuando recibe `compare` y el runtime no lo pasa. | El diagnóstico anunciado no queda consultable; no afecta a `off`/`on`. | No usar `shadow` como evidencia de comportamiento. |
| R3 | baja | `.dockerignore` excluye `tests/` y las sondas de `scripts/probe-*.mjs` y `scripts/verify-studio-sandbox.mjs` importan `tests/helpers/env.mjs`. | `npm test` no puede completar dentro de la imagen; los gates se ejecutan en el checkout del host. | Verificar en el host, no dentro del contenedor. |
| R4 | media | El serializador de turnos, la interceptación de «PARA» y el plazo absoluto envuelven `handleAgentChat` y se aplican también con la feature `off`; no hay watchdog de cola. | Cambio de comportamiento del canal aun con la feature apagada; un turno en cola puede vencer antes de ejecutarse. | Aceptar el cambio de comportamiento del canal o aislarlo detrás del flag antes de operar. |

## Verificación

Las pruebas usan `DATA_DIR` temporal y un servidor HTTP LLM local. No necesitan claves reales ni envían mensajes por Telegram. Comprueban el enrutamiento, historial, protocolo, herramientas, confirmaciones, reanudación, cancelación, pausas y validación. Las respuestas del modelo en estas pruebas son simuladas: demuestran el cableado y los controles, no la calidad semántica de todos los proveedores en producción.

Verificación de esta entrega sobre `main` (**7a19551** y fixes posteriores): sintaxis **441/441**, suite Node **246/246**, set dorado **60/60**, selfchecks incluidos en `npm test`, integridad del dato **PASS**, smoke **19/19** y escaneo de secretos **PASS**. Los **15** escenarios de integración del runtime están incluidos en la suite. Se corrigió el aislamiento de los entrypoints que bootstrappeaban `data/` en clon limpio; no se desactivaron aserciones ni la guardia.

```bash
node --test tests/unit/agent-control.test.mjs tests/unit/agent-runtime.test.mjs tests/unit/agent-runtime-validation.test.mjs tests/integration/agent-runtime.test.mjs
npm run check
npm test
node scripts/smoke.mjs
```

Antes de activar en la instancia operativa, siga el set dorado y la verificación de ledger de `CONTRATOS_CONGELADOS.md`. Pruebe allí las frases del cuadro con el proveedor configurado.

La CI de GitHub (`.github/workflows/ci.yml`) está en **rojo también en `main` `ec293fb`**, antes de esta entrega: en un clon sin `data/`, `tests/voice/session.test.mjs` importa la cadena de la aplicación y el store bootstrapea la semilla en `ROOT/data`, de modo que la guardia de integridad falla con «archivo nuevo inesperado en data/: agenda-data.json» (`Integridad del dato real: FAIL`). No es una regresión de esta rama: el mismo fallo aparece en la base limpia. Para verificar en un clon virgen, siembre `data/` o aísle los tests de voz con `DATA_DIR`, como se hizo en la verificación de esta entrega. Los gates de esta entrega se ejecutaron con `data/` sembrada y `DATA_DIR` temporal: sintaxis, suite, selfchecks, integridad, smoke y secretos en PASS.

## Pausa y reversión

### Pausa inmediata

1. `POST /api/features/agent_runtime/pause` detiene esta feature sin reiniciar el proceso; el pendiente del runtime se conserva y se informa como pausado.
2. El interruptor global existente y `FEATURES_KILLSWITCH=all` tienen prioridad sobre la pausa individual y sobre el modo guardado.
3. Apagar mientras el modelo responde impide el siguiente paso; los efectos ya terminados no se revierten solos.

### Reversión al flujo anterior

1. Establezca `mode: "off"` por el endpoint autenticado de features (`POST /api/features/agent_runtime` con `{"mode":"off"}`) y confirme que `effectiveMode` es `off` y que no hay pausa ni kill switch activos.
2. Retire cualquier `FEATURE_AGENT_RUNTIME=on` del entorno del proceso; el valor de entorno gana al modo guardado. Reinicie ese mismo proceso para recargar el entorno.
3. Si hay que retirar el código, revierta el merge del pull request (o aplique `git revert` sobre los commits `1a1192b` y `cd18d05`) y abra una rama nueva. Revertir es una operación nueva: no reescriba ni fuerce la rama publicada.
4. Verifique que `/api/features`, `/api/features/status` y el canal siguen respondiendo y que la entrada vuelve al intérprete anterior.

Apagar la feature, revertir el merge o desinstalar el código **no** borra lo realizado ni el historial: un pendiente del runtime queda conservado y se informa como pausado hasta reactivar o recibir «PARA». No restaure `data/` ni revierta operaciones externas (envíos, eventos de calendario, jobs) sin revisar antes los efectos registrados y el ledger.

## Estado de despliegue local (2026-11-30)

- `main` contiene el PR #1 fusionado; CI de `main` en verde.
- Instancia local `http://127.0.0.1:3000` reiniciada con el código integrado.
- `agent_runtime` activo en la instancia local (`effectiveMode: on`); el valor por defecto en código sigue siendo `off`.
- Telegram: canal listo y polling activo. La prueba de recepción real queda pendiente de un mensaje del Owner.
- LLM: proveedor configurado disponible; no se cambiaron modelo, base URL ni claves.
- Google Calendar/Gmail: **bloqueados por `GOOGLE_RECONNECT`**; el refresh token de `beticosa1@gmail.com` no es válido. El Owner debe autorizar de nuevo en `/api/auth/google/start?label=Google`; después ejecutar `/api/google/sync`.
- No se enviaron correos ni mensajes externos de prueba; la validación de mutaciones fue con `dryRun` y datos temporales.
