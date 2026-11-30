/**
 * Ingesta consentida de archivos del PC → memoria NOVAGENDA (t60).
 *
 *   POST /api/memory/ingest
 *   body: {paths:[absolutas], tags?:[], recursive?:bool, dryRun?:bool, confirm?:bool}
 *
 * `dryRun` es true por defecto; para persistir hay que enviar
 * `{dryRun:false, confirm:true}`. El módulo `lib/memory/files.mjs` aplica la
 * allowlist por petición, límites, bloqueo de secretos y extracción de texto.
 *
 * Se usa un archivo de ruta independiente (`memory-ingest.mjs`) para no
 * colisionar con `lib/routes/memory.mjs` de t59/t61; la ruta es estática y no
 * colisiona con `/api/memory/:id`.
 */
import { bodyOf, respond, route } from '../agenda/http.mjs';
import { ingestFiles } from '../memory/files.mjs';

export const name = 'memory-ingest';
export const priority = 125;

function actorOf(ctx) {
  const user = ctx?.auth?.user;
  return user && user !== 'local' ? String(user) : 'api';
}

async function ingestRoute(ctx) {
  const report = await ingestFiles(await bodyOf(ctx, {}), { actor: actorOf(ctx) });
  return respond(ctx, 200, report);
}

export const routes = [
  {
    method: 'POST',
    path: '/api/memory/ingest',
    name: 'memory.ingest.files',
    maxBodyBytes: 131_072,
    handler: route(ingestRoute)
  }
];

export default { name, priority, routes };
