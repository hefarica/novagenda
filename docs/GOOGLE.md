# Google en NOVAGENDA

## Autorización

Una sola reconexión de Google solicita:

- `calendar` — calendario y Meet por `conferenceData`.
- `gmail.modify` — leer, etiquetar, archivar, borradores.
- `gmail.send` — enviar (siempre pasa por la Oficina).
- `gmail.readonly` — lectura compatible con el autopiloto existente.
- `gmail.settings.basic` — filtros/ajustes básicos.
- `drive` — archivos y exportaciones.
- `documents`, `spreadsheets`, `presentations` — Google Docs/Sheets/Slides.
- `tasks` — Google Tasks.
- `meetings.space.created` — espacios de Meet.

Las conexiones antiguas no tienen estos permisos: Integraciones debe mostrar
“reconectar Google”. El callback de OAuth sigue validando `state` y no expone
tokens.

## Rutas nuevas

| Método | Ruta | Uso |
|---|---|---|
| GET | `/api/gmail/labels` | etiquetas |
| GET | `/api/gmail/messages?q=&limit=` | listar mensajes |
| GET | `/api/gmail/messages/:id` | leer mensaje |
| POST | `/api/gmail/drafts` | crear borrador (no envía) |
| POST | `/api/gmail/reply-draft` | borrador de respuesta en el hilo |
| POST | `/api/gmail/messages/:id/modify` | añadir/quitar labels |
| POST | `/api/gmail/messages/:id/archive` | quitar INBOX |
| GET | `/api/drive/files` | listar Drive |
| GET | `/api/drive/files/:id` | metadatos del archivo |
| GET | `/api/drive/files/:id/export` | exportar Doc/Sheet/Slide |

Los envíos (`/api/gmail/send`) siguen creando una **propuesta 202** por defecto.
El envío directo requiere el flag explícito y auditado de la Oficina.

## Límites

- `gmail.modify` no borra permanentemente; el archivado solo quita `INBOX`.
- Drive exporta como máximo 25 MB por archivo.
- Docs/Sheets/Slides se exportan a OOXML; no se editan in-place desde aquí.
- Meet se crea como enlace de Calendar; la API de Meet no se usa para grabar
  reuniones ni acceder a transcripciones.
- **Gemini y Google Translate ya tienen integración opcional** por API key (`POST /api/google/translate` y `/api/google/gemini`); no se conceden con OAuth de Gmail y requieren una API key de Google Cloud. Sin clave responden 503, no fingen acceso. Son APIs de
  Google Cloud y requieren una API key/proyecto propio. NOVAGENDA no finge
  acceso a ellos.
- Google Workspace puede exigir verificación de la app para scopes sensibles en
  cuentas fuera del proyecto de prueba.

## Pruebas

Con `DATA_DIR` temporal, un transporte Google mockeado:

1. OAuth contiene `gmail.modify`, `gmail.send`, `drive` y `meetings.space.created`.
2. Una conexión sin `gmail.modify` no puede crear borradores.
3. Crear borrador no llama a `/messages/send`.
4. Etiquetar/archivar no borra permanentemente.
5. Drive sin scope responde 403 `DRIVE_SCOPE_REQUIRED`.

