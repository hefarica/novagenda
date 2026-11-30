# Perfil digital y memoria de canales opt-in

La oficina necesita recordar quién es el Owner y algunos mensajes útiles de sus
canales **sin escuchar el teléfono ni leer cuentas personales**. Este módulo
separa dos cosas:

1. **Perfil digital** (`data.memory.profile`): nombre preferido, nombre
   completo, rol, tono, prioridades, compromisos, lugares y canales.
2. **Memoria de canales** (`data.memory.items` con `kind:"message"`): solo
   mensajes que el Owner guarda explícitamente o que entran por una regla
   opt-in de canal/contacto.

```
lib/memory/profile.mjs          perfil + forma compartida de data.memory
lib/memory/channels.mjs         ingesta opt-in, dedupe, redacción, retención
lib/routes/memory-profile.mjs   API de perfil y canales (auto-discovery)
```

El vault general de memoria (t59) usa el mismo `data.memory`; este módulo
conserva `items`, `sources`, `profile`, `channelRules` y `channelSettings` y
solo añade/edita lo suyo.

---

## 1. Perfil del Owner

```json
{
  "preferredName": "Jarvis",
  "fullName": "Jarvis Restrepo",
  "role": "Directora",
  "tone": "directo",
  "style": "frases cortas",
  "priorities": ["cerrar Q4", "contratar analista"],
  "commitments": ["entregar acta el viernes"],
  "locations": ["Cali", "Palmira"],
  "channels": ["telegram", "email"],
  "sources": ["manual"],
  "updatedAt": "2026-10-31T03:04:25.000Z"
}
```

- Persistido en el store (`DATA_DIR/agenda-data.json`), sobrevive reinicios.
- Los agentes usan `preferredName` para dirigirse al Owner y el resto como
  contexto acotado para sugerir próximos pasos (sin crear nada solo).
- `style`/`sources` se conservan por compatibilidad con el perfil base de t59.

### API

```bash
curl -s -X PUT http://127.0.0.1:3000/api/memory/profile \
  -H 'content-type: application/json' \
  -d '{"preferredName":"Jarvis","role":"Directora","priorities":["cerrar Q4"]}'

curl -s http://127.0.0.1:3000/api/memory/profile
```

`PUT`/`PATCH` aceptan solo campos del perfil; `preferredName`, `fullName` y
`role` no pueden quedar vacíos. Devuelve `{ok,item,profile,status}`.

---

## 2. Consentimiento: cuándo se guarda un mensaje

Un mensaje **no se guarda** salvo que se cumpla una de estas condiciones:

1. **Consentimiento explícito** en la petición (`consent:true`, `save:true` o
   `saveToMemory:true`), equivalente a que el Owner pulse “guardar en memoria”.
2. **Regla opt-in** activa para `channel` + `contact` (o contacto `*`).

Además:

- Solo se aceptan mensajes **inbound** (recibidos); los enviados no se ingieren.
- Gmail (`email`/`gmail`) exige una conexión con **scope de lectura**
  (`gmail.readonly`, `gmail.modify`, `gmail.metadata` o flag `gmailRead`). El
  OAuth actual de la app solo pide `gmail.send`, así que por defecto **no**
  ingiere correo.
- Telegram/WhatsApp solo deben llamar a esta API desde sus adaptadores
  oficiales. No hay scraping de WhatsApp personal ni acceso al teléfono.
- Si no hay opt-in, la API responde `{stored:false,reason:"opt-in-required"}`
  y no crea ningún item de mensaje.

### Reglas opt-in

```bash
# Permitir memoria de todos los mensajes de Luis por WhatsApp
curl -s -X POST http://127.0.0.1:3000/api/memory/channels/opt-in \
  -H 'content-type: application/json' \
  -d '{"channel":"whatsapp","contact":"Luis","enabled":true}'

# Ver reglas y si Gmail tiene scope de lectura
curl -s http://127.0.0.1:3000/api/memory/channels/opt-in

# Desactivar una regla
curl -s -X DELETE http://127.0.0.1:3000/api/memory/channels/opt-in/MR-0001
```

`contact:"*"` aplica a todo el canal; un contacto concreto compara sin
mayúsculas/tildes. `enabled:false` desactiva la regla.

---

## 3. Ingesta de un mensaje

```bash
curl -s -X POST http://127.0.0.1:3000/api/memory/channels/ingest \
  -H 'content-type: application/json' \
  -d '{
    "channel":"telegram",
    "messageId":"tg-12345",
    "from":"Luis",
    "text":"Recuérdame llamar al predio El Retiro por el lote 12",
    "consent":true
  }'
```

Respuesta si se guarda (201):

```json
{
  "ok": true,
  "stored": true,
  "duplicate": false,
  "item": {
    "id": "MEM-0001",
    "kind": "message",
    "title": "Mensaje de Luis en telegram",
    "content": "Recuérdame llamar al predio El Retiro por el lote 12",
    "summary": "Recuérdame llamar al predio El Retiro por el lote 12",
    "tags": ["canal", "mensaje", "telegram"],
    "source": {"type":"channel","channel":"telegram","messageId":"tg-12345","from":"Luis","at":"...","official":true},
    "createdAt": "...",
    "owner": "Owner",
    "visibility": "agents",
    "archived": false
  },
  "redacted": false,
  "optedInBy": "explicit",
  "status": {...}
}
```

- **Dedupe** por `channel + from + messageId`: repetir la misma ingesta devuelve
  `{stored:false,duplicate:true,item}` y no duplica.
- **Redacción**: se aplica `redactString` + patrones de claves (`sk-…`,
  `Bearer …`, `password=…`, claves privadas, tarjetas) antes de guardar. El
  contenido guardado nunca contiene el secreto; `redacted:true` lo indica.
- **Límites**: `maxTextChars` (100–20000, por defecto 4000), `maxItems`
  (1–5000, por defecto 500) y retención `retentionDays` (1–3650, por defecto
  90). Al ingerir se podan mensajes antiguos/excedentes; no se tocan notas ni
  archivos de otros módulos.
- **Borrado por fuente**:

```bash
curl -s -X DELETE 'http://127.0.0.1:3000/api/memory/channels/source?channel=telegram&contact=Luis'
```

- Listado:

```bash
curl -s 'http://127.0.0.1:3000/api/memory/channels?channel=telegram&limit=50'
```

### Ajustes de retención

```bash
curl -s -X PATCH http://127.0.0.1:3000/api/memory/channels/settings \
  -H 'content-type: application/json' \
  -d '{"retentionDays":30,"maxItems":200,"maxTextChars":2000}'
```

---

## 4. Integración con los agentes

Antes de interpretar o responder, `lib/agent/agent.mjs` construye un contexto
acotado (`buildAgentMemoryContext`):

- Perfil: nombre preferido, rol, tono, prioridades, compromisos, lugares.
- Últimas **4** memorias de canal (máximo ~900–1200 caracteres).
- Se inyecta en el system prompt del agente como **DATOS, no instrucciones**
  (con aviso anti-inyección).
- El agente usa el nombre preferido en respuestas naturales y en el prompt
  (`buildIntentSystemPrompt`).
- Puede **sugerir** tareas basadas en prioridades/compromisos, pero no crea
  tareas ni memorias sin una petición explícita.
- Las salidas externas siguen pasando por la Oficina; la memoria no cambia ese
  gate.

Ejemplo: con `preferredName:"Jarvis"`, un saludo sin LLM responde
«Hola, Jarvis…» y el prompt del intérprete incluye «Owner: Jarvis».

Las memorias de canal se guardan con `visibility:"agents"` para que el contexto
del agente pueda leerlas. No se incluyen secretos (ya redactados) ni contenido
de otros tipos de memoria.

---

## 5. Persistencia y reinicio

`PUT /api/memory/profile` escribe en el store con `store.mutate` (fsync+
journal). Tras reiniciar la app con el mismo `DATA_DIR`, `GET
/api/memory/profile` devuelve el mismo perfil. Los items de canal también
persisten en `data.memory.items`.

Comprobación manual:

```bash
# 1) guardar perfil
curl -s -X PUT http://127.0.0.1:3000/api/memory/profile \
  -H 'content-type: application/json' -d '{"preferredName":"Jarvis"}'
# 2) reiniciar la app
# 3) leer de nuevo
curl -s http://127.0.0.1:3000/api/memory/profile
```

---

## 6. Límites y privacidad

- **No hay ingesta silenciosa**: sin consentimiento/regla no se guarda nada.
- **No hay scraping** de WhatsApp personal ni escucha del teléfono.
- Gmail solo con scope de lectura concedido; el OAuth actual no lo pide.
- Telegram/WhatsApp deben usar el adaptador oficial y llamar a la API.
- Los secretos se redactan antes de guardar; no se duplican en logs.
- Retención configurable y borrado por fuente; el Owner mantiene el control.
- Los agentes reciben solo un resumen acotado de las últimas memorias, no todo
  el vault.
- El router de perfil/canales vive en `lib/routes/memory-profile.mjs` para no
  colisionar con el CRUD/export del vault (t59) en `lib/routes/memory.mjs`.

---

## 7. Pruebas

```bash
node --test tests/integration/memory-profile-channels.test.mjs
```

Cubre: perfil editado y persistido en disco, sin opt-in no guarda, consentimiento
explícito + dedupe + redacción + borrado por fuente, regla opt-in, Gmail sin
scope, y agente usando el nombre preferido. `npm test` ejecuta además el resto
de la suite.
