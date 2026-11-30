/**
 * API del autopilot de correo (t65).
 *
 *   GET   /api/email/autopilot
 *   PATCH /api/email/autopilot
 *   POST  /api/email/autopilot/enable
 *   POST  /api/email/autopilot/run   (dryRun=true por defecto)
 */
import { bodyOf } from '../agenda/http.mjs';
import { HttpError } from '../http/errors.mjs';
import {
  autopilotView, enableAutopilot, getAutopilotSettings, runEmailAutopilot, updateAutopilotSettings
} from '../email/autopilot.mjs';
import { gmailReadStatus } from '../google.mjs';

export const name = 'email-autopilot';
export const priority = 249;

function toHttp(error) {
  if (error instanceof HttpError) return error;
  return new HttpError(error?.status || 500, error?.code || 'AUTOPILOT_ERROR', error?.message || 'Error del autopilot.', {
    details: error?.details
  });
}

async function bodyObject(ctx) {
  const body = await bodyOf(ctx, {});
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_BODY', 'Se espera un objeto JSON.', { field: 'body' });
  }
  return body;
}

function getRoute(ctx) {
  return ctx.json(200, autopilotView());
}

async function patchRoute(ctx) {
  const body = await bodyObject(ctx);
  try {
    const settings = await updateAutopilotSettings(body);
    return ctx.json(200, { ok: true, settings, ...autopilotView() });
  } catch (error) {
    throw toHttp(error);
  }
}

async function enableRoute(ctx) {
  const body = await bodyObject(ctx);
  const enabled = body.enabled !== false;
  try {
    const settings = await enableAutopilot({ enabled });
    return ctx.json(200, { ok: true, enabled: settings.enabled, settings, ...autopilotView() });
  } catch (error) {
    if (error?.code === 'GMAIL_READ_SCOPE_REQUIRED') {
      const scope = gmailReadStatus();
      throw new HttpError(409, 'GMAIL_READ_SCOPE_REQUIRED', error.message || 'Falta el permiso de lectura de Gmail.', {
        details: { needs_gmail_read_scope: true, connectionId: scope.connectionId, instruction: scope.instruction }
      });
    }
    throw toHttp(error);
  }
}

async function runRoute(ctx) {
  const body = await bodyObject(ctx);
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
    throw new HttpError(400, 'INVALID_TYPE', 'dryRun debe ser booleano.', { field: 'dryRun' });
  }
  const dryRun = body.dryRun !== false;
  try {
    const report = await runEmailAutopilot({
      dryRun,
      now: new Date(),
      connectionId: body.connectionId || null
    });
    const status = report.ok ? 200 : (report.code === 'AUTOPILOT_DISABLED' ? 409 : 200);
    return ctx.json(status, report);
  } catch (error) {
    throw toHttp(error);
  }
}

export const routes = [
  { method: 'GET', path: '/api/email/autopilot', name: 'email.autopilot.get', handler: getRoute },
  { method: 'PATCH', path: '/api/email/autopilot', name: 'email.autopilot.patch', handler: patchRoute },
  { method: 'POST', path: '/api/email/autopilot/enable', name: 'email.autopilot.enable', handler: enableRoute },
  { method: 'POST', path: '/api/email/autopilot/run', name: 'email.autopilot.run', handler: runRoute }
];
