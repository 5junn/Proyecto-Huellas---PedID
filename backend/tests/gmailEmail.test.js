const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const nodemailer = require('nodemailer');
const app = require('../index');
const db = require('../src/db');

test('Gmail envía códigos de registro y recuperación a la dirección indicada', { timeout: 5_000 }, async (t) => {
  const settings = {
    EMAIL_PROVIDER: 'gmail',
    GMAIL_USER: 'huellas-qa@example.invalid',
    GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
    RESEND_API_KEY: 'resend-qa',
    EMAIL_FROM: 'onboarding@resend.dev',
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const account = {
    id_usuario: 23,
    correo: 'huellas-qa@hotmail.com',
    nombres: 'Cuenta de prueba',
    contrasena_cifrada: 'scrypt-qa',
    version_sesion: 1,
  };
  const promotions = [];
  let completeRecovery;
  const recoverySent = new Promise((resolve) => { completeRecovery = resolve; });
  t.mock.method(db, 'withTransaction', async () => 0);
  t.mock.method(db, 'queryAsync', async (sql, params) => {
    if (sql.includes('SELECT u.*')) return [[account]];
    if (sql.includes('SET nonce = ?')) {
      promotions.push(params[3]);
      if (sql.includes('verificaciones_recuperacion')) completeRecovery();
    }
    return [{ affectedRows: 1 }];
  });
  const messages = [];
  const transportMock = t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async (message) => {
      messages.push(message);
      const accepted = message.to.address.endsWith('@example.invalid') ? [] : [message.to.address];
      return { messageId: '<correo-qa@example.invalid>', accepted };
    },
  }));
  const warn = t.mock.method(console, 'warn', () => {});

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;
  const http = global.fetch;
  const resend = t.mock.method(global, 'fetch', async () => {
    throw new Error('No se esperaba una solicitud a Resend.');
  });
  const requestCode = (path, correo) => http(`${base}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ correo }),
  });

  for (const correo of ['huellas-qa@gmail.com', 'huellas-qa@utp.edu.pe']) {
    const response = await requestCode('register/code', correo);
    assert.equal(response.status, 202);
    await response.json();
  }
  const rejected = await requestCode('register/code', 'huellas-qa@example.invalid');
  assert.equal(rejected.status, 503);
  assert.doesNotMatch((await rejected.json()).message, /Gmail|SMTP/);
  assert.match(warn.mock.calls[0].arguments[0], /Gmail no confirmó/);

  const recovery = await requestCode('password-reset/code', account.correo);
  assert.equal(recovery.status, 202);
  await recovery.json();
  await recoverySent;

  assert.deepEqual(promotions, ['huellas-qa@gmail.com', 'huellas-qa@utp.edu.pe', account.correo]);
  assert.deepEqual(messages.map((message) => message.to.address), [
    'huellas-qa@gmail.com', 'huellas-qa@utp.edu.pe', 'huellas-qa@example.invalid', account.correo,
  ]);
  for (const message of messages) {
    assert.deepEqual(message.from, { name: 'Huellas PetID', address: settings.GMAIL_USER });
    assert.match(message.text, /\b\d{6}\b/);
  }
  assert.equal(resend.mock.callCount(), 0);
  const [transport] = transportMock.mock.calls[0].arguments;
  assert.equal(transport.host, 'smtp.gmail.com');
  assert.equal(transport.port, 465);
  assert.equal(transport.secure, true);
  assert.equal(transport.auth.pass, 'abcdefghijklmnop');
});
