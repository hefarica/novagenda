# Memoria en la interfaz (t62)

Vista **Memoria** de NOVAGENDA para gestionar recuerdos, perfil del Owner,
ingesta consentida de archivos y export a Obsidian. No ingiere nada en segundo
plano ni muestra secretos.

## Acceso

- Menú lateral → **◈ Memoria**.
- En Organización, el resumen incluye **Memoria y perfil ›**.
- El tutorial guiado tiene una parada específica de Memoria.

## Recuerdos

- **Buscar** por título, contenido o etiqueta; filtros por tipo, acceso, estado
  (activos/archivados), etiqueta y fuente.
- **Añadir nota** con título, contenido, etiquetas y acceso:
  - `Privada` / `Interna`: solo el Owner.
  - `Compartida` / `Agentes`: visibles para el contexto acotado de los agentes.
- Cada tarjeta indica si es **visible para agentes** o **solo Owner**.
- **Ver detalle**: contenido completo, fuente, etiquetas y metadatos.
- **Archivar**: deja de aparecer en activos y sigue consultable en Archivados.
- **Olvidar**: elimina el recuerdo con confirmación explícita.

## Perfil del Owner

Edita nombre preferido, nombre completo, rol, tono, estilo, prioridades y
compromisos. Se guarda en `data.memory.profile` mediante
`PUT /api/memory/profile`; los agentes lo usan para dirigirse al Owner y como
contexto acotado. Persiste tras reiniciar.

## Archivos y carpetas del PC

El navegador no puede leer rutas locales por sí solo: se escriben **rutas
absolutas** (una por línea) y el servidor local las procesa con su allowlist.

1. **Previsualizar** (`dryRun:true`): muestra ingested/omitidos/bloqueados/errores
   sin escribir nada.
2. **Ingerir seleccionados**: exige confirmación y envía
   `dryRun:false, confirm:true` a `POST /api/memory/ingest`.
3. Los secretos (`.env`, claves, tokens) y rutas sensibles se bloquean; el
   contenido bloqueado **no se muestra**.

Límites y formatos están en `docs/MEMORIA_ARCHIVOS.md`.

## Export Obsidian

**Exportar Obsidian** descarga el ZIP de `GET /api/memory/export?includeArchived=true`
con `MEMORY_INDEX.md`, `PROFILE.md` y un `.md` por recuerdo.

## APIs usadas

- `GET /api/memory?q=&kind=&tag=&source=&archived=&limit=&offset=`
- `GET/POST/PATCH/DELETE /api/memory...` (detalle, alta, archivo, olvido)
- `GET/PUT /api/memory/profile`
- `POST /api/memory/ingest`
- `GET /api/memory/export`

La vista solo consume estas rutas; no modifica `lib/**` ni datos reales desde el
navegador.

## Verificación

```bash
node --check public/js/memory.js
node scripts/verify-memory.mjs http://127.0.0.1:PUERTO_TEMPORAL
```

Cubre: alta/búsqueda/detalle/archivo/olvido, perfil persistente tras recarga,
previsualización y aplicación de ingesta con `.env` bloqueado, export ZIP,
parada de tutorial, 0 excepciones y responsive 390/960/1335.

Servidor de prueba con `DATA_DIR` temporal; nunca contra el 3000 real.
