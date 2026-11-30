# Ingesta consentida de archivos y carpetas (memoria NOVAGENDA)

> Convierte archivos que el Owner **selecciona explícitamente** en items de
> memoria (`kind: "file"`) con texto extraído, hash, metadatos y tags. Nunca
> escanea un disco completo, nunca copia binarios y bloquea secretos.

- Módulo: `lib/memory/files.mjs`.
- Ruta: `lib/routes/memory-ingest.mjs` → **`POST /api/memory/ingest`**
  (archivo separado para no chocar con `lib/routes/memory.mjs` de t59/t61; la
  ruta es estática y no colisiona con `/api/memory/:id`).
- Tests: `tests/integration/memory-files.test.mjs` (5 pruebas, fixture real).

---

## 1. Petición

```http
POST /api/memory/ingest
Content-Type: application/json
```

```json
{
  "paths": ["C:\\Users\\Ana\\Documents\\Proyecto"],
  "tags": ["proyecto-x", "cliente"],
  "recursive": true,
  "dryRun": true,
  "confirm": false
}
```

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| `paths` | string[] | sí | 1–20 rutas **absolutas** (archivos o carpetas). Cada petición es su propia allowlist. |
| `tags` | string[] | no | Hasta 12 tags; se normalizan a minúsculas y `kebab-case`. |
| `recursive` | boolean | no | Si una ruta es carpeta, desciende. Por defecto `false`. |
| `dryRun` | boolean | no | **Por defecto `true`**: analiza y devuelve el informe sin escribir. |
| `confirm` | boolean | para aplicar | La ingesta real exige `confirm:true` junto a `dryRun:false`. |

- `dryRun:true` no escribe nada, no crea items y no modifica `data.memory`.
- `dryRun:false` sin `confirm:true` → `400 CONFIRMATION_REQUIRED`.
- Máximo 20 rutas por petición; se deduplican.

### Ejemplo dry-run (PowerShell)

```powershell
$body = @{
  paths = @("$PWD\docs")
  tags = @("equipo")
  recursive = $true
  dryRun = $true
} | ConvertTo-Json
Invoke-RestMethod -Uri http://127.0.0.1:3000/api/memory/ingest `
  -Method Post -ContentType application/json -Body $body
```

### Ejemplo aplicar

```bash
curl -s -X POST http://127.0.0.1:3000/api/memory/ingest \
  -H 'content-type: application/json' \
  -d '{"paths":["/home/ana/Documentos/Proyecto"],"recursive":true,"dryRun":false,"confirm":true,"tags":["proyecto-x"]}'
```

---

## 2. Informe de respuesta

```json
{
  "ok": true,
  "dryRun": false,
  "ingested": [
    {
      "id": "MEM-0001",
      "kind": "file",
      "title": "notas",
      "content": "Hola desde la fixture…",
      "summary": "Hola desde la fixture…",
      "tags": ["proyecto-x", "archivo", "txt"],
      "source": { "type": "file", "path": "C:\\…\\notas.txt", "mtime": "…" },
      "links": [],
      "hash": "9f2c…",
      "bytes": 1240,
      "mtime": "…",
      "createdAt": "…",
      "updatedAt": "…",
      "owner": "owner",
      "visibility": "private",
      "archived": false,
      "mime": "text/plain",
      "extraction": { "type": "text", "chars": 45, "truncated": false }
    }
  ],
  "skipped": [
    { "path": "C:\\…\\manual.pdf", "reason": "pdf_not_supported" }
  ],
  "blocked": [
    { "path": "C:\\…\\.env", "reason": "secret_file_name" }
  ],
  "errors": [
    { "path": "C:\\…\\raro.docx", "error": "DOCX sin texto extraíble." }
  ],
  "bytes": 1240,
  "counts": { "ingested": 1, "skipped": 1, "blocked": 1, "errors": 1, "files": 4 }
}
```

- En `dryRun` los items de `ingested` llevan `id:null`; al aplicar reciben
  `MEM-0001`, `MEM-0002`, … (secuencia compartida de la memoria).
- `bytes` es la suma de los archivos que sí se ingieren (incluidos binarios en
  modo metadatos); los omitidos/bloqueados no suman.
- `skipped`: PDF, symlinks omitidos, archivo/lote demasiado grande, duplicado,
  límite de memoria.
- `blocked`: secretos por nombre/contenido, raíz de disco, AppData/.ssh/.git,
  ruta fuera del árbol, symlink que apunta fuera.
- `errors`: fallo de lectura/extracción no fatal (el archivo puede quedar en
  metadatos si es un documento corrupto).

---

## 3. Reglas de seguridad de rutas

1. **Solo rutas absolutas** (`path.isAbsolute`). Una ruta relativa devuelve
   `400 ABSOLUTE_PATH_REQUIRED`.
2. **Allowlist por petición**: cada archivo se resuelve con `realpath` y debe
   quedar dentro de una de las raíces seleccionadas (`withinRoot`, sin `..`).
3. **Raíz de disco** (`C:\`, `/`) → `blocked` con `drive_root`.
4. **UNC** (`\\servidor\...`) → `blocked` con `unc_path`.
5. **Segmentos prohibidos** en cualquier punto:
   `AppData`, `.ssh`, `.git`, `.aws`, `.gnupg`, `.docker`, `.kube`, `Windows`,
   `System Volume Information`, `$RECYCLE.BIN`.
6. **Nombres de secreto**: `.env` (excepto `.env.example`), `.pem`, `.key`,
   `.master-key`, `.p12`, `.pfx`, `.ppk`, `.jks`, `.keystore`,
   `id_rsa/id_dsa/id_ecdsa/id_ed25519`, `.git-credentials`, `.npmrc`, `.netrc`.
7. **Symlinks**: nunca se siguen. Si el destino resuelto queda **fuera** de la
   raíz elegida → `blocked` (`outside_selected_tree`); si queda dentro →
   `skipped` (`symlink_skipped`). También se cubren junctions de Windows.
8. No se escanea el directorio padre de lo elegido ni el disco: solo se listan
   las rutas indicadas.
9. La lectura usa el `realpath` verificado y se comprueba de nuevo el tamaño.

> Nota práctica: si eliges una carpeta dentro de `AppData`, se bloqueará (es
> intencional). Para fixtures de prueba se usa una carpeta fuera de AppData.

---

## 4. Límites

| Límite | Valor |
|---|---|
| Archivos por petición | **100** (`file_limit`) |
| Tamaño por archivo | **5 MB** (`file_too_large`) |
| Bytes por lote | **20 MB** (`batch_limit`) |
| Memoria total compartida | **20 MB** (`memory_limit_bytes`), contando items existentes |
| Items de memoria | **20 000** (`memory_limit`) |
| Contenido guardado por item | **200 000 caracteres**; se trunca y se marca `extraction.truncated` |
| Tags | 12 por petición; se añaden `archivo` y la extensión (máx. 12) |
| Rutas por petición | 20 |

Los límites se evalúan antes de aceptar cada archivo; el informe explica el
motivo. Un mismo hash no se ingiere dos veces (`duplicate_hash`).

---

## 5. Formatos y extracción

| Extensión | Tratamiento |
|---|---|
| `.txt`, `.md`, `.markdown`, `.json`, `.csv`, `.tsv`, `.log` y otros textos (`.yaml/.yml/.xml/.html/.css/.js/.mjs/.ts/.py/.sql/.ini/.conf/.sh/.bat/.ps1/.rst`) | Texto UTF-8/UTF-16 con BOM; si parece binario se trata como binario. |
| `.docx` | `readZip` + `word/document.xml`, headers/footers/footnotes/endnotes; párrafos y tabs. |
| `.xlsx` | `readZip` + `sharedStrings.xml` y celdas de las hojas (`s`, `inlineStr`, valores); nombre de hoja. |
| `.pptx` | `readZip` + `ppt/slides/slideN.xml`; separa diapositivas. |
| `.pdf` | **No soportado**: `skipped` con `pdf_not_supported`. |
| Otros binarios | Item con **solo metadatos/hash** (`content:""`, `extraction.metadataOnly:true`); el binario no se copia. |

El hash es **SHA-256 del archivo completo**; `bytes` es el tamaño del archivo.
`mtime` se guarda en el item y en `source.mtime`.

---

## 6. Secretos

Antes de persistir se escanea el contenido completo (texto extraído + bytes
UTF-8) y se bloquea el archivo si coincide con:

- cabeceras de clave privada (`-----BEGIN … PRIVATE KEY-----`),
- claves AWS (`AKIA…`),
- tokens GitHub (`ghp_…`, `gho_…`, `ghu_…`, `ghs_…`, `ghr_…`),
- claves OpenAI (`sk-…`), Slack (`xox…`), Google (`AIza…`),
- JWT (`eyJ…`),
- asignaciones `api_key/token/secret/password = <valor largo>`.

El motivo reportado es `secret_content:<tipo>`; **el valor del secreto nunca se
incluye en el informe, item, logs ni resumen**. Los nombres de archivo secretos
se bloquean antes de leer (`secret_file_name`).

---

## 7. Item de memoria y persistencia

Se respeta el esquema compartido de t59:

```json
{
  "id": "MEM-0001",
  "kind": "file",
  "title": "notas",
  "content": "…texto extraído…",
  "summary": "…",
  "tags": ["equipo", "archivo", "txt"],
  "source": { "type": "file", "path": "C:\\…", "mtime": "…" },
  "links": [],
  "hash": "sha256(archivo)",
  "bytes": 1240,
  "mtime": "…",
  "createdAt": "…",
  "updatedAt": "…",
  "owner": "owner",
  "visibility": "private",
  "archived": false,
  "mime": "text/plain",
  "extraction": { "type": "text", "chars": 45, "truncated": false }
}
```

- Se guarda en `data.memory.items` con `store.mutate` (fsync/journal del store).
- `visibility:"private"`: solo el Owner; para que los agentes accedan debe
  cambiarse a `shared` o `agents` con la API de memoria de t59.
- Se añade la fuente a `data.memory.sources` sin duplicar.
- `data.memory.profile` y `data.memory.channelRules/channelSettings` no se tocan.
- Tras reiniciar, los items siguen en `DATA_DIR/agenda-data.json` (probado
  leyendo el archivo persistido).
- Los binarios no se copian: solo hash/metadatos; el contenido textual de
  documentos sí se guarda (acotado).

---

## 8. Errores HTTP

| Código | HTTP | Causa |
|---|---|---|
| `ABSOLUTE_PATH_REQUIRED` | 400 | Alguna ruta no es absoluta. |
| `CONFIRMATION_REQUIRED` | 400 | Se pidió aplicar sin `confirm:true`. |
| `UNKNOWN_FIELD` | 400 | Campo no permitido en el body. |
| `INVALID_TYPE` / `INVALID_PATH` | 400 | `paths`/`tags` mal formados, ruta vacía o con control. |
| `TOO_MANY` | 400 | Más de 20 rutas. |

Los bloqueos por política **no** son errores HTTP: se informan en `blocked` con
`200`.

---

## 9. Pruebas

```bash
node --test tests/integration/memory-files.test.mjs
```

La fixture (en el workspace, fuera de AppData) incluye:

- `notas.txt`, `datos.json`, `reporte.csv`, `sub/archivo.md`,
- `informe.docx`, `reporte.xlsx`, `presentacion.pptx` reales (render local),
- `binario.bin`, `documento.pdf`,
- `.env`, `clave.pem`, `notas-privadas.txt` con token,
- carpeta `.ssh`,
- junction/symlink a una carpeta **fuera** del árbol.

Verifica (5/5):

1. validación de absolutas, `confirm`, campos extra y bloqueo de raíz/AppData,
2. dry-run con extracción DOCX/XLSX/PPTX, binario sin contenido y **cero**
   escrituras; secretos y PDF clasificados,
3. apply con ids `MEM-`, persistencia, `sources`, API de memoria de t59 y
   ausencia de tokens/binarios en el store,
4. idempotencia por hash en una segunda pasada,
5. items conservados en el archivo del store (reinicio).

Además: `node --check`, `npm run check` y `npm test`.

---

## 10. Limitaciones conocidas

- PDF no se extrae (se reporta omitido); no hay OCR.
- DOCX/XLSX/PPTX se leen con el lector ZIP propio; documentos cifrados o con
  compresión no soportada se guardan como metadatos y se reporta el error.
- No se indexan subcarpetas si `recursive:false`.
- La UI de selección de carpetas es responsabilidad de frontend; esta tarea solo
  expone el contrato HTTP.
- Los symlinks nunca se siguen (por diseño); si el Owner elige un symlink como
  raíz, se omite y se informa.
