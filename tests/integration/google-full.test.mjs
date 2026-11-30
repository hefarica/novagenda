import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, importLib, startTestApp } from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('novagenda-google-full-');
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
const { store, encryptJSON } = await importLib('lib/store.mjs');
const google = await importLib('lib/google.mjs');
const app = await startTestApp();

const calls = [];
function setConnection(scope) {
  return store.mutate((data) => {
    const token = encryptJSON({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() + 3_600_000,
      scope
    });
    data.googleConnections = [{
      id: 'g-full', label: 'Google full', email: 'owner@example.com',
      createdAt: new Date().toISOString(), token, calendars: [],
      sync: { lastSyncAt: null, lastError: null, calendars: {} }
    }];
    data.settings.defaultGoogle = { connectionId: 'g-full' };
  });
}

google.setGoogleTransport(async (url, options = {}) => {
  const text = String(url);
  calls.push({ url: text, method: options.method || 'GET', body: options.body || null });
  if (text.includes('/gmail/v1/users/me/labels')) {
    return new Response(JSON.stringify({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] }), { status: 200 });
  }
  if (text.includes('/gmail/v1/users/me/drafts')) {
    return new Response(JSON.stringify({ id: 'draft-1', message: { id: 'msg-1', threadId: 'th-1' } }), { status: 200 });
  }
  if (text.includes('/gmail/v1/users/me/messages/m1') && text.includes('format=metadata')) {
    return new Response(JSON.stringify({
      id: 'm1', threadId: 'th-1',
      payload: { headers: [
        { name: 'From', value: 'Ana <ana@example.com>' },
        { name: 'Subject', value: 'Propuesta' },
        { name: 'Message-ID', value: '<m1@example.com>' },
        { name: 'References', value: '<root@example.com>' }
      ] }
    }), { status: 200 });
  }
  if (text.includes('/gmail/v1/users/me/messages/m1/modify')) {
    return new Response(JSON.stringify({ id: 'm1', labelIds: ['STARRED'] }), { status: 200 });
  }
  if (text.includes('/drive/v3/files/d1/export')) {
    return new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 });
  }
  if (text.includes('/drive/v3/files/d1')) {
    return new Response(JSON.stringify({
      id: 'd1', name: 'Plan', mimeType: 'application/vnd.google-apps.document',
      modifiedTime: new Date().toISOString()
    }), { status: 200 });
  }
  if (text.includes('/drive/v3/files')) {
    return new Response(JSON.stringify({ files: [{ id: 'd1', name: 'Plan', mimeType: 'application/vnd.google-apps.document' }] }), { status: 200 });
  }
  return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
});

test.after(async () => {
  google.resetGoogleTransport();
  await app.close();
});

test('OAuth pide scopes completos de Gmail, Drive y Meet', () => {
  const url = google.googleOAuthUrl({ redirectUri: 'http://127.0.0.1:3000/api/auth/google/callback', state: 's' });
  for (const scope of ['gmail.modify', 'gmail.send', 'gmail.readonly', 'gmail.settings.basic', 'drive', 'documents', 'spreadsheets', 'presentations', 'tasks', 'meetings.space.created']) {
    assert.match(decodeURIComponent(url), new RegExp(scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('Gmail: labels, borrador, respuesta y modify sin envío', async () => {
  const scopes = [
    google.GMAIL_READ_SCOPE, google.GMAIL_MODIFY_SCOPE, google.GMAIL_SEND_SCOPE,
    google.GMAIL_SETTINGS_SCOPE, google.DRIVE_SCOPE, google.DOCS_SCOPE,
    google.SHEETS_SCOPE, google.SLIDES_SCOPE, google.TASKS_SCOPE, google.MEET_CREATE_SCOPE
  ].join(' ');
  await setConnection(scopes);
  assert.equal((await google.listGmailLabels()).length, 1);
  const draft = await google.createGmailDraft({ to: 'ana@example.com', subject: 'Hola', body: 'Texto' });
  assert.equal(draft.id, 'draft-1');
  const reply = await google.createGmailReplyDraft({ messageId: 'm1', body: 'Gracias' });
  assert.equal(reply.threadId, 'th-1');
  const modified = await google.modifyGmailMessage({ id: 'm1', addLabelIds: ['STARRED'], removeLabelIds: ['INBOX'] });
  assert.deepEqual(modified.labelIds, ['STARRED']);
  assert.ok(!calls.some((call) => /\/messages\/send/.test(call.url)), 'un borrador no debe enviar');
});

test('Drive: lista, metadatos y exportación binaria', async () => {
  const scopes = `${google.DRIVE_SCOPE} ${google.GMAIL_READ_SCOPE} ${google.GMAIL_MODIFY_SCOPE}`;
  await setConnection(scopes);
  const listed = await google.listDriveFiles({ query: "name contains 'Plan'" });
  assert.equal(listed.files[0].id, 'd1');
  const meta = await google.getDriveFile({ id: 'd1' });
  assert.match(meta.exportMimeType, /wordprocessingml/);
  const exported = await google.exportDriveFile({ id: 'd1' });
  assert.equal(exported.bytes, 4);
  assert.equal(exported.base64, Buffer.from([80, 75, 3, 4]).toString('base64'));
});

test('Drive sin scope responde DRIVE_SCOPE_REQUIRED', async () => {
  await setConnection(google.GMAIL_READ_SCOPE);
  await assert.rejects(() => google.listDriveFiles(), (error) => error.code === 'DRIVE_SCOPE_REQUIRED' && error.status === 403);
});
