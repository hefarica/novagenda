# Estado de la oficina y conexiones pendientes

**Fecha:** 2026-10-31
**App local:** http://127.0.0.1:3000 · PID 29968 · 387 rutas / 47 módulos · SW `2026-10-30.145` · modo `asistido`
**Datos reales:** agenda 1 · inbox 1 · tareas 0 · rutinas 0 · reuniones 0 · OKR 0 · documentos 2 · encargos del Estudio 5
**Servicio 8765:** http://127.0.0.1:8765 · PID 15756 · `OrgDNA-Local/1.0` · solo lectura en esta verificación (intacto)

---

## 0. Asistente de puesta en marcha

Ya está dentro de la app: **Puesta en marcha** (menú ⚡ o botón azul del Inicio).
Tiene ocho pasos, presets por proveedor y a **Jarvis** al lado para explicar
qué falta. Los campos técnicos vienen resueltos; tú escribes usuario,
contraseña o token. La guía completa está en
[GUIA_PUESTA_EN_MARCHA.md](GUIA_PUESTA_EN_MARCHA.md).

---

## 1. Lo que ya está construido y probado

| Área | Estado |
|---|---|
| Puesta en marcha asistida con presets, progreso, equipo y Jarvis | Funciona |
| Agenda, reuniones y rutinas: crear, editar, borrar, duplicar | Funciona |
| Tareas y compromisos: crear, editar, cerrar, reabrir, borrar, duplicar | Funciona |
| Dictado por voz (una vez y continuo) | Funciona en el navegador; el permiso del micrófono lo das tú |
| Panel de Jarvis en el hero de Inicio | Conversación por texto y voz, Whisper local, respuestas de Chief of Staff |
| Fondo 3D y motion graphics | Canvas ligero, una figura por vista, tema claro/oscuro y movimiento reducido |
| Impresión / PDF de Agenda, Base, Tareas, Rutinas, Jornada y OKR | Funciona |
| Exportación CSV de Jornada, OKR y Tareas | Funciona |
| Búsqueda global (Ctrl K) con Agenda, Tareas, Rutinas, Documentos, Wiki, Personas, Tablas y Aprobaciones | Funciona |
| Documentos Word, Excel y PowerPoint con marca de agua | Funciona |
| Correo saliente SMTP, bandeja IMAP, hilos, reglas y borradores | Código listo; sin cuentas conectadas |
| Google Calendar / Gmail / Drive (OAuth y sincronización) | Conectado: beticosa1@gmail.com (Calendar + envío Gmail) |
| Telegram | Conectado y probado; conversación natural de Chief of Staff, texto, voz y video |
| Organización de 24 agentes y 4 equipos | CRUD, jerarquía, capacidades e importación OrgDNA |
| Estudio de entregables | Presentaciones PPTX, documentos DOCX y proyectos de código ZIP |
| Equipo interno de agentes, propuestas, aprobación N0–N3 y ledger | Funciona |
| Recordatorios y priorización (nudges) | Motor activo; sin canales de entrega configurados |
| Copia de seguridad y restauración | Funciona |
| Etiquetas de seguridad, auditoría, cifrado de secretos | Funciona |

**Verificación actual (2026-11-30):** sintaxis 433/433 · suite completa node --test (voz, multiagente, memoria, REA) + set dorado 60/60 + autocheques + integridad PASS · smoke 19/19 · 416 rutas / 48 módulos · `voice_realtime=off`, `multi_agent=off` · 0 secretos expuestos.

---

## 2. Lo que bloquea el uso real

Sin esto la app **no puede** enviar correos, leer tu Gmail, responder WhatsApp, avisarte por Telegram ni agendar en tu Google. No es código pendiente: son permisos y credenciales.

### 2.1 Google (Calendar, Gmail, Drive) — **hecho**

Proyecto `agenda-copilot-p95`, cliente **NOVAGENDA Web** y cuenta
`beticosa1@gmail.com` conectada. Calendar, **envío** de Gmail y **lectura** de
Gmail (`gmail.readonly`) están autorizados por OAuth. El autopiloto de correo
está **activo** en modo opt-in: lee correo (solo GET), propone/crea tareas
locales antes del vencimiento y no envía, borra, etiqueta ni modifica Gmail.
Su ventana es de 10 minutos, con backoff y contadores visibles en
`/api/workflows/status` (último estado `ok`).

También quedaron registradas las URLs:

```
http://127.0.0.1:3000/api/auth/google/callback
http://localhost:3000/api/auth/google/callback
```

### 2.2 Correo saliente y bandeja

Dos caminos:

1. **Recomendado:** conectar la cuenta por Google OAuth (arriba). Sirve para Gmail y Calendar.
2. **Alternativa:** cuenta SMTP/IMAP con contraseña de aplicación:
   - SMTP: `smtp.gmail.com`, puerto `465`, TLS.
   - IMAP: `imap.gmail.com`, puerto `993`, TLS.
   - Usuario y contraseña de aplicación (no la contraseña normal).

Dónde se pega: **Integraciones → Correo**.

### 2.3 Telegram

Necesito:

- Token del bot (BotFather).
- Tu chat ID o el de los destinatarios.
- Decisión: polling local o webhook público.

Dónde se pega: **Integraciones → Canales → Telegram**.

### 2.4 WhatsApp

Hay que elegir una vía, porque no son equivalentes:

- **WhatsApp Business API (oficial):** número dedicado, verificación de negocio, costo por conversación. Más estable y no arriesga tu número principal.
- **Puente no oficial (whatsmeow/Baileys):** usa tu número actual, lee historial y responde; puede caerse o ser bloqueado por WhatsApp. Para el número principal no lo recomiendo.

Necesito: decisión, número y, si es no oficial, el dispositivo donde se empareja el QR. La aprobación por chat se mantiene: nada sale sin tu visto bueno.

### 2.5 Tu equipo y Chromium

Para que los agentes usen tu computador y el navegador:

- Instalar/registrar Desktop Commander como servidor MCP.
- Instalar/registrar Playwright MCP con un perfil de Chromium.
- Rutas de los ejecutables y token de emparejamiento.

Dónde se pega: **Integraciones → MCP**.

### 2.6 Tu estilo de redacción

Para que escriba como Héctor y no como un bot genérico necesito **muestras reales**:

- Mínimo 25 correos tuyos por registro (cliente, proveedor, entidad, colega, familiar).
- Exportados desde Gmail o pegados en **Estilo**.

Sin muestras, el sistema usa un perfil formal genérico; eso no cumple “que suene a mí”.

### 2.7 Recordatorios

El motor está activo, pero **canales de entrega están vacíos**. Para que te recuerde de verdad hay que marcar al menos uno: correo, Telegram o WhatsApp. Dónde: **Integraciones → Recordatorios**.

### 2.8 Micrófono

El dictado usa el micrófono del navegador. La primera vez Chrome pide permiso; hay que concederlo. No se puede automatizar ni fingir.

---

## 3. Orden en que lo conectaría

1. Google en modo lectura y modo sombra: ver calendario y correo, sin enviar nada.
2. Correo de prueba a ti mismo; verificar firma, adjunto y formato.
3. Telegram: un mensaje de ida y vuelta.
4. WhatsApp en sombra: leer un chat y proponer respuesta, sin enviar.
5. Primer envío real N2 con tu aprobación.
6. Recién entonces, autonomía por contacto y modo total.

Cada paso queda en el ledger y se puede revertir.

---

## 4. Límites que no voy a disimular

- El estilo se acerca, no se clona. Con muestras suficientes puede pasar por ti en la mayoría de los correos; alguien que te conozca mucho puede notar diferencias.
- WhatsApp no oficial puede fallar o provocar bloqueo del número.
- Desktop Commander da acceso real a tu disco; un texto malicioso de una web podría intentar usarlo. Por eso el ejecutor solo acepta payloads aprobados, no texto libre.
- El 80 % de trabajo ofimático es una meta de uso real, no una cifra que pueda declarar sin medirla contigo.
- La oficina no reemplaza tu criterio en temas legales, dinero o compromisos con terceros: esos siguen en N3.

---

## 5. Qué necesito de ti, en una frase

Abre **Puesta en marcha** y empieza por Jarvis. Cada servicio se pega ahí y
se prueba en el mismo paso. Si prefieres decírmelo por chat, dime cuál de
estas tres rutas quieres seguir:

1. **“Te doy Google y Telegram”** → me pasas Client ID/Secret y token; conecto lectura y hacemos la primera prueba.
2. **“Empieza por correo”** → me das una cuenta SMTP/IMAP de prueba y conectamos envío real.
3. **“Sigue solo local”** → autorizas que siga con módulos internos (reglas de correo, cuarentena, versionado de documentos) sin conexiones externas.

Sin una de esas tres, cualquier avance adicional es cosmético.











---

## 6. Última verificación de release (t54 — 2026-10-31)

**Estado:** app real arriba y verificada; **release QA con gates en verde**. No se
reinició la app ni se escribió en el dato real ni en el servicio 8765 durante esta
verificación (solo lecturas y descargas GET).

| Gate | Resultado |
|---|---|
| `npm run check` | **433/433** archivos OK |
| `npm test` | suite completa node --test + set dorado **60/60** + autocheques + integridad del dato real **PASS** |
| `npm run smoke` | **19/19** flujos |
| `npm run verify:studio` (3000) | **10/10** (24 perfiles, 4 equipos, 5 encargos, sin excepciones JS) |
| `npm run verify:motion` (3000) | **19/19** |
| `npm run verify:voice` | **10/10** (Whisper local, OGG/Opus) |
| `verify-theme.mjs` (3000) | **33/33** (claro/oscuro/sistema, contraste AA, responsive) |
| `verify-studio-sandbox.mjs` | **28/28** (fixtures seguro/fallo/peligroso, timeout, QA anti-upgrade, cola) |
| `verify-studio-queue.mjs` | **10/10** (202, reintentos, recuperación, 3 intentos) |
| `verify-studio-ui.mjs` (instancia temporal) | **33/33** (presets, QA, sandbox, conectores, cola) |

**Descargas reales (3000, GET):**
- PPTX de presentación: 33.554 B, ZIP OOXML válido con `[Content_Types].xml`,
  `_rels/.rels`, `ppt/presentation.xml` y **8 diapositivas**; MIME
  `application/vnd.openxmlformats-officedocument.presentationml.presentation`.
- DOCX: 8.060 B, OOXML válido con `word/document.xml`.
- ZIP de código: 5.263 B, legible con `README.md` (6 entradas).
- También se descargó un PPTX directo de `/api/docs` (mismo tamaño y válido).

**Presets y QA/sandbox:**
- Los 5 encargos reales son **anteriores** a los presets visuales y al sandbox de
  t52: están `done` con artefacto descargable, pero **no** traen `preset/visual/preview`
  ni `qa/sandbox/publishable`. Es una limitación de datos históricos, no del código.
- En una instancia temporal se verificó el pipeline actual: presentación con preset
  `creativo`, `visual` y `preview`, QA `pass` y `publishable=true`; proyectos de
  código con `sandbox=passed`, QA `pass` y `publishable=true`. La cola usa estados
  `queued/running/done` con worker activo en proceso.

**Secretos:** escaneo de 12 respuestas de API (health, bootstrap, settings, LLM,
MCP, jobs, organización, memoria, workflows, canales, features) y de logs locales:
**0 patrones de claves reales** (`sk-`, `AIza`, `ya29.`, Bearer, claves privadas,
tokens de Telegram, JWT). Los campos `auth` (estado), `vault[].secret` (booleanos)
y `p95Components[].key` (nombres de componente) son metadatos, no secretos.
`scripts/check-secrets.mjs` solo detecta **fixtures de test** (`sk-fixture-…` y una
clave privada falsa en `tests/integration/memory-files.test.mjs`), no producción.

**8765:** `GET /` → **200**, `OrgDNA-Local/1.0`, 107.392 B,
sha256 `e42d2ce297510aad24e551a7d601aafe05956d6266212edb5205cbd119849f3c`;
sin escrituras durante la verificación.

**Configuración real observada:** `mode=asistido`, `allowAutonomousOutbound=true`,
`allowDirectSend=false`, features **12/12 `on`**, worker del Estudio activo,
autopiloto de correo activo (`gmail.readonly`, último estado `ok`, 5 pasadas,
250 mensajes analizados, 26 tareas). La autonomía solo se aplica en modo
`total`/`autónomo` con riesgo ≤2, contacto conocido y nunca N3.


## Bloque de agentes 2026 (t68–t71)

- **Google total:** OAuth con Calendar, Gmail modify/send/readonly/settings,
  Drive, Docs, Sheets, Slides, Tasks y Meet. Rutas nuevas de labels, mensajes,
  borradores, respuesta, modify/archive y Drive list/export. Los envíos externos
  siguen siendo propuesta 202 de la Oficina.
- **Cerebro compartido:** `/api/agents/context` entrega el mismo snapshot
  acotado a los 24 perfiles (Owner, memoria, agenda, tareas, integraciones y
  vista actual), sin secretos. `/api/agents/delegate/batch` ejecuta lotes en
  paralelo con límite e idempotencia; cada interacción guarda agentId/agentName.
- **Panel de agentes:** contexto visible, última interacción, selector de voz,
  prueba de voz y lote paralelo desde Organización.
- **Segundo plano:** worker de agentes con cola/límite/errores aislados y
  autopilot Gmail que registra una interacción por correo sin duplicar.
- **Estado:** `http://127.0.0.1:3000`, 410 rutas, health 200.
- **Pendiente del Owner:** reconectar Google para conceder los scopes nuevos
  (Drive/Meet/Gmail modify). El endpoint de estado expone `missingScopes`.
- **Limitación:** Gemini y Google Translate no se obtienen con OAuth de Gmail;
  requieren API key de Google Cloud. No se simula ese acceso.

## Ronda 5

- Gmail autopilot puede recorrer hasta **500 correos** por pasada (paginación de 50; antes 50).
- El panel de Integraciones muestra si faltan scopes de Google y permite reconectar.
- Acciones nuevas del agente: `redactar_correo`, `responder_correo`, `traducir` y `gemini_consultar`.
- `POST /api/google/translate` y `POST /api/google/gemini` quedan disponibles solo con API key de Google Cloud; sin clave responden 503.
- Navegación del agente ejecutada por la UI al recibir `actions[type=navigate]`.
- Gates actuales: suite completa node --test, 433/433 check, smoke 19/19, 416 rutas.
- Conexión Google actual: OAuth con scopes completos (`missingScopes=[]`), Drive responde 200 y Gmail crea borradores reales. Gemini/Translate siguen requiriendo API key de Google Cloud.
