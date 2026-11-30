# Telegram y el agente LLM conversacional

## Qué cambia

La feature `agent_runtime` amplía la entrada compartida `handleAgentChat`. Con el modo `on`, el lenguaje libre pasa al LLM configurado en la aplicación con el historial reciente, el contexto de memoria de NOVAGENDA y las observaciones reales de las herramientas. El modelo decide un paso, la aplicación lo valida y ejecuta mediante el gate existente, y devuelve el resultado al modelo antes del siguiente paso.

Se conserva `llmComplete`, su proveedor, modelo, configuración, presupuestos y mecanismo de secretos. No hay otro bot, otra API key ni otro receptor de Telegram. Las rutas existentes —incluida `POST /api/telegram/webhook`— permanecen vigentes.

El protocolo interno es JSON con tres decisiones: `call`, `ask` y `answer`. Es compatible con el cliente textual actual; no introduce llamadas a herramientas nativas específicas de un proveedor. `call` solo admite el catálogo registrado y argumentos saneados. La aplicación ejecuta las acciones; una respuesta textual del modelo no produce una escritura.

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
| `shadow` | Conserva el flujo anterior y registra un diagnóstico de entrada sin ejecutar el runtime ni llamar a otro modelo. |
| `on` | El runtime recibe el lenguaje libre antes de las respuestas por expresiones y antes de `TeamOrchestrator`. Las herramientas y confirmaciones conservan los servicios existentes. |

El `shadow` de esta entrega es **solo diagnóstico de entrada**. No es una comparación semántica del LLM en producción: el cliente actual registra consumo en el store. Las comparaciones de comportamiento se ejecutan con un proveedor local simulado en las pruebas. Esto no sustituye la validación del proveedor real antes del despliegue operativo.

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

## Verificación

Las pruebas usan `DATA_DIR` temporal y un servidor HTTP LLM local. No necesitan claves reales ni envían mensajes por Telegram. Comprueban el enrutamiento, historial, protocolo, herramientas, confirmaciones, reanudación, cancelación, pausas y validación. Las respuestas del modelo en estas pruebas son simuladas: demuestran el cableado y los controles, no la calidad semántica de todos los proveedores en producción.

Verificación de esta entrega sobre la base `ec293fbdd2e44dd581b032aded8542d89a86b24c`: sintaxis **441/441**, suite Node **243/243**, set dorado **60/60**, selfchecks incluidos en `npm test`, integridad del dato **PASS**, smoke **19/19** y escaneo de secretos **PASS**. Los 14 escenarios de integración del runtime están incluidos en la suite. Durante la verificación se corrigió el aislamiento de nueve pruebas heredadas y una fecha relativa de un fixture; no se desactivaron sus aserciones ni la guardia de integridad.

```bash
node --test tests/unit/agent-control.test.mjs tests/unit/agent-runtime.test.mjs tests/unit/agent-runtime-validation.test.mjs tests/integration/agent-runtime.test.mjs
npm run check
npm test
node scripts/smoke.mjs
```

Antes de activar en la instancia operativa, siga el set dorado y la verificación de ledger de `CONTRATOS_CONGELADOS.md`. Pruebe allí las frases del cuadro con el proveedor configurado.

## Pausa y reversión

Use `POST /api/features/agent_runtime/pause` para parar esta feature, o el mecanismo global existente. Para volver al flujo anterior, establezca `mode: "off"` y retire/cambie cualquier override `FEATURE_AGENT_RUNTIME=on` del entorno. `FEATURES_KILLSWITCH=all` tiene prioridad sobre ambos.

Apagar la feature no borra lo realizado ni el historial. Un pendiente del runtime queda conservado y se informa como pausado hasta reactivar o recibir «PARA». No restaure datos ni revierta operaciones externas sin revisar primero los efectos registrados.
