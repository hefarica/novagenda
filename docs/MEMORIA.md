# Memoria persistente compartida (NOVAGENDA)

> La memoria vive en `data.memory` del store principal (`agenda-data.json`), por
> lo que usa la misma escritura atómica, backups y journal (`memory.create`,
> `memory.update`, `memory.archive`, `memory.delete`, `memory.profile`).
> No hay una segunda base de datos ni se copian `store.secrets`.

## Modelo

```json
{
  "memory": {
    "version": 1,
    "items": [
      {
        "id": "MEM-0001",
        "kind": "note|file|message|profile",
        "title": "…",
        "content": "texto (nunca binario)",
        "summary": "…",
        "tags": ["…"],
        "source": {"type":"manual|file|channel|agent","path":null,"url":null,"channel":null},
        "links": ["[[Otra nota]]"],
        "hash": "sha256 del contenido",
        "bytes": 123,
        "createdAt": "…",
        "updatedAt": "…",
        "owner": "owner",
        "visibility": "private|shared|agents|interno",
        "archived": false
      }
    ],
    "sources": [],
    "profile": {
      "preferredName": "", "fullName": "", "role": "", "tone": "", "style": "",
      "priorities": [], "commitments": [], "locations": [], "channels": [],
      "sources": [], "updatedAt": null
    }
  }
}
```

- `private`/`interno`: solo el Owner.
- `shared`/`agents`: visibles para búsquedas y contexto acotado de agentes.
- `profile` y `sources` son compartidos; no se borran al crear/editar items.
- `data.memory.channelRules`/`channelSettings` (canales, t61) se conservan.

## Límites

| Límite | Valor |
|---|---|
| items | 20 000 |
| contenido por item | 2 MB UTF-8 |
| total de contenido | 20 MB |
| tags | 30, máx. 40 caracteres |
| links | 50, máx. 500 caracteres |
| summary | 1 000 caracteres |

El contenido debe ser texto; los binarios se rechazan (`MEMORY_BINARY_NOT_ALLOWED`)
y los archivos se ingieren extrayendo texto (módulo `files.mjs`, t60), no
guardando bytes. No se ingestan automáticamente correo, canales ni teléfono:
solo items que lleguen por API o una acción explícita.

## API

Autenticadas (`auth:'default'`); el Owner controla crear/editar/archivar/borrar.

| Método | Ruta | Uso |
|---|---|---|
| GET | `/api/memory?q=&kind=&tag=&source=&limit=&offset=&archived=` | listar/buscar |
| GET | `/api/memory/search?…` | alias de búsqueda |
| POST | `/api/memory` | crear `{title,content,summary?,kind?,tags?,links?,source?,visibility?}` |
| GET | `/api/memory/:id` | detalle |
| PATCH | `/api/memory/:id` | editar campos parciales |
| POST | `/api/memory/:id/archive` | `{confirm:true}` archiva |
| DELETE | `/api/memory/:id` | `{confirm:true}` elimina |
| GET | `/api/memory/stats` | conteos/bytes |
| GET | `/api/memory/export[?includeArchived=true]` | ZIP Obsidian |
| GET/PUT | `/api/memory/profile` | perfil mínimo (ruta `memory-profile`, t61) |
| GET/POST | `/api/memory/channels*` | canales consentidos (t61/t60) |

`POST` responde `201 {ok,item,stats}`. Búsqueda devuelve
`{ok,items,count,total,offset,limit,stats}`. Los errores propios:
`MEMORY_TITLE_REQUIRED`, `MEMORY_REQUIRED`, `MEMORY_INVALID_KIND`,
`MEMORY_INVALID_VISIBILITY`, `MEMORY_ITEM_TOO_LARGE`, `MEMORY_LIMIT_ITEMS`,
`MEMORY_LIMIT_BYTES`, `MEMORY_NOT_FOUND`, `CONFIRM_REQUIRED` (400/413/404).

### Export Obsidian

`GET /api/memory/export` genera un ZIP con:

- `MEMORY_INDEX.md` (frontmatter + enlaces `[[archivo|título]]`),
- `PROFILE.md`,
- un `.md` por item con frontmatter YAML (`id`, `kind`, `title`, `tags`,
  `links`, `source_type`, `source_path`, `created`, `updated`, `owner`,
  `visibility`, `archived`) y cuerpo Markdown.

No se ejecuta Obsidian ni se escriben binarios. Los nombres se derivan de
`id + slug` para evitar colisiones. Se puede abrir el ZIP con `readZip`/`unzip`.

## Agentes

Herramientas deterministas añadidas al catálogo (`lib/agent/schema.mjs`):

- `memoria_buscar {query?,kind?,tag?,tags?,limit?}`: solo devuelve memorias
  `shared`/`agents`; acota el contenido por item.
- `memoria_agregar {title,content,summary?,kind?,tags?,links?,visibility?}`:
  **requiere confirmación explícita** (`requiresConfirmation:true`); por defecto
  crea `private`. El agente no puede archivar ni borrar.

`buildIntentSystemPrompt` inyecta un bloque acotado (≤1 200 caracteres) con el
perfil y hasta 6 memorias compartidas recientes; nunca el vault completo ni
items privados. Para detalle se usa `memoria_buscar`.

## Auditoría y persistencia

Cada mutación usa `store.mutate` (fsync + journal) y añade actividad
`type:'memory'`; los labels del journal permiten reconstruir la operación. Los
items sobreviven reinicios; el test de integración crea items, reinicia un
proceso lector con el mismo `DATA_DIR` y verifica que siguen ahí.

## Verificación

```powershell
npm test
node --test tests/integration/memory.test.mjs
```

Prueba cubre: crear/listar/buscar, privacidad para agentes, perfil, archivar con
confirmación, borrar, límites, export ZIP/frontmatter y persistencia tras
reinicio. Todas las pruebas usan `DATA_DIR` temporal.
