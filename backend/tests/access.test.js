const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const app = require('../index');
const db = require('../src/db');
const { DEMO_SEED_HASH, signToken, verifyPassword } = require('../src/utils/security');

test('La contraseña de la cuenta de demostración está deshabilitada', () => {
  assert.equal(verifyPassword('password123', DEMO_SEED_HASH), false);
});

test('Las rutas privadas rechazan solicitudes sin una sesión de la API', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const privateRoutes = [
    ['GET', '/auth/me'],
    ['GET', '/auth/propietarios'],
    ['POST', '/auth/propietarios'],
    ['POST', '/auth/staff'],
    ['GET', '/auth/usuarios'],
    ['GET', '/clinica/lotes-vacunas'],
    ['POST', '/clinica/lotes-vacunas'],
    ['POST', '/clinica/vacunas'],
    ['GET', '/mascotas/reportes/extravios'],
    ['GET', '/clinica/dashboard'],
    ['POST', '/mascotas'],
    ['GET', '/mascotas/alertas-gps'],
    ['POST', '/mensajeria/enviar'],
    ['POST', '/ia/resumen-clinico'],
  ];

  for (const [method, path] of privateRoutes) {
    const response = await fetch(base + path, { method });
    assert.equal(response.status, 401, `${method} ${path}`);
    await response.json();
  }
});

test('El registro público requiere un código de correo', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nombres: 'Propietario de prueba',
      dni: '80000001',
      telefono: '999000001',
      correo: 'propietario@example.invalid',
      direccion: 'Lima',
      password: 'Clave-local-de-prueba-01',
    }),
  });

  assert.equal(response.status, 400);
  const data = await response.json();
  assert.match(data.message, /código de seis dígitos/);
  assert.equal(data.token, undefined);
});


test('Los rechazos de correo no consumen el cupo de códigos enviados', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/auth/register/code`;
  const http = global.fetch;
  const originalProvider = process.env.EMAIL_PROVIDER;
  const originalKey = process.env.RESEND_API_KEY;
  const originalFrom = process.env.EMAIL_FROM;
  delete process.env.EMAIL_PROVIDER;
  process.env.RESEND_API_KEY = 'clave-ficticia-de-prueba';
  process.env.EMAIL_FROM = 'Huellas QA <onboarding@resend.dev>';
  t.after(() => {
    if (originalProvider !== undefined) process.env.EMAIL_PROVIDER = originalProvider;
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
    if (originalFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = originalFrom;
  });

  let rejectEmail = true;
  t.mock.method(db, 'withTransaction', async () => 0);
  t.mock.method(db, 'queryAsync', async () => [{ affectedRows: 1 }]);
  t.mock.method(global, 'fetch', async () => rejectEmail
    ? Response.json({ name: 'validation_error', message: 'Información interna de prueba' }, { status: 403 })
    : Response.json({ id: 'correo-qa' }));
  t.mock.method(console, 'warn', () => {});

  const requestCode = () => http(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ correo: 'propietario@example.invalid' }),
  });

  for (let attempt = 0; attempt < 9; attempt++) {
    const rejected = await requestCode();
    assert.equal(rejected.status, 503);
    const body = await rejected.json();
    assert.doesNotMatch(body.message, /Resend|Información interna/);
    assert.ok(body.retryAfterSeconds > 0);
  }

  rejectEmail = false;
  for (let sent = 0; sent < 8; sent++) {
    const response = await requestCode();
    assert.equal(response.status, 202);
    assert.equal((await response.json()).retryAfterSeconds, 60);
  }
  const limited = await requestCode();
  assert.equal(limited.status, 429);
  assert.ok((await limited.json()).retryAfterSeconds > 0);
  assert.equal(global.fetch.mock.callCount(), 17);
});

test('Una sesión emitida antes del cambio de contraseña queda revocada', async (t) => {
  const account = {
    id_usuario: 23,
    correo: 'propietario@example.invalid',
    nombres: 'Propietario de prueba',
    rol: 'Propietario',
    id_propietario: 19,
    version_sesion: 1,
  };
  t.mock.method(db, 'queryAsync', async () => [[account]]);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');

  const url = `http://127.0.0.1:${server.address().port}/api/auth/me`;
  const previous = signToken({ id: account.id_usuario, sessionVersion: 2 });
  const current = signToken({ id: account.id_usuario, sessionVersion: 2, revision: 1 });

  const expiredSession = await fetch(url, { headers: { Authorization: `Bearer ${previous}` } });
  assert.equal(expiredSession.status, 401);
  await expiredSession.json();

  const validSession = await fetch(url, { headers: { Authorization: `Bearer ${current}` } });
  assert.equal(validSession.status, 200);
  assert.equal((await validSession.json()).usuario.id, account.id_usuario);
});

test('El error de alta identifica el campo obligatorio sin registrar los datos enviados', async (t) => {
  t.mock.method(db, 'queryAsync', async () => [[{ rol: 'Propietario', id_propietario: 19, version_sesion: 0 }]]);
  t.mock.method(db, 'withTransaction', async () => {
    throw Object.assign(new Error('Error MySQL de prueba'), {
      code: 'ER_NO_DEFAULT_FOR_FIELD',
      sqlMessage: "Field 'referencia_anterior' doesn't have a default value",
      sql: "INSERT INTO mascotas (nombre) VALUES ('Nombre privado de prueba')",
    });
  });
  const log = t.mock.method(console, 'error', () => {});
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/mascotas`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signToken({ id: 23, sessionVersion: 2 })}`,
    },
    body: JSON.stringify({ nombre: 'Nombre privado de prueba' }),
  });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error, 'Error al guardar la mascota en la base de datos.');
  const detail = log.mock.calls[0].arguments.join(' ');
  assert.match(detail, /ER_NO_DEFAULT_FOR_FIELD.*mascotas\.referencia_anterior/);
  assert.doesNotMatch(detail, /Nombre privado de prueba|INSERT INTO/);
});

test('Un propietario solo puede retirar su propia mascota y el alta queda en MySQL', async (t) => {
  t.mock.method(db, 'queryAsync', async () => [[{ rol: 'Propietario', id_propietario: 19, version_sesion: 0 }]]);
  const writes = [];
  t.mock.method(db, 'withTransaction', (work) => work({
    async query(sql, [id]) {
      if (sql.startsWith('SELECT')) return [[{ id_mascota: id, id_propietario: id === 2 ? 19 : 20 }]];
      writes.push(sql);
      return [{ affectedRows: 1 }];
    },
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/gestion`;
  const remove = (path) => fetch(`${base}/${path}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${signToken({ id: 23, sessionVersion: 2 })}` },
  });

  assert.equal((await remove('usuarios/9')).status, 403);
  assert.equal((await remove('mascotas/1')).status, 404);
  assert.equal(writes.length, 0);
  assert.equal((await remove('mascotas/2')).status, 200);
  assert.match(writes[0], /^UPDATE mascotas SET archivado_en/);
  assert.ok(writes.every((sql) => sql.startsWith('UPDATE')));
});
