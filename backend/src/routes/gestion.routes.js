const express = require('express');
const db = require('../db');
const { normalizePhone, DEMO_SEED_HASH } = require('../utils/security');
const { requireSession, allowRoles, OWNER_ROLES } = require('../utils/session');
const { validDay, clinicToday, daysBetween, vaccineStatus } = require('../utils/clinicDates');
const { requestPasswordResetCode } = require('../services/emailCodeService');

const router = express.Router();
const admin = allowRoles(['Administrador']);
const petAccess = allowRoles(['Administrador', ...OWNER_ROLES]);
router.use(requireSession);

class EditError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function text(value, max) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean.length > max) throw new EditError(400, 'Acorta los datos del formulario.');
  return clean;
}

function required(value, max, label) {
  const clean = text(value, max);
  if (!clean) throw new EditError(400, `Ingresa ${label}.`);
  return clean;
}

function oneOf(value, options, label) {
  if (!options.includes(value)) throw new EditError(400, `Selecciona ${label}.`);
  return value;
}

async function row(conn, sql, params) {
  const [[record]] = await conn.query(sql, params);
  if (!record) throw new EditError(404, 'El registro ya no está disponible.');
  return record;
}

async function change(conn, sql, params) {
  const [result] = await conn.query(sql, params);
  if (!result.affectedRows) throw new EditError(404, 'El registro ya no está disponible.');
}

function operation(work, transactional = true) {
  return async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Identificador inválido.' });

    try {
      const handle = (conn) => work(conn, id, req.body || {}, req.user);
      const result = transactional ? await db.withTransaction(handle) : await handle({ query: db.queryAsync });
      return res.json(result || { success: true });
    } catch (error) {
      if (error instanceof EditError) return res.status(error.status).json({ error: error.message });
      if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe otro registro con esos datos.' });
      if (error.code === 'ER_ROW_IS_REFERENCED_2') {
        return res.status(409).json({ error: 'El registro está vinculado a otros datos de la clínica.' });
      }
      if (error.code === 'ER_DATA_TOO_LONG') return res.status(400).json({ error: 'Algún dato supera el largo admitido por la base de datos.' });
      console.error('[Gestión]', req.method, error.code || error.name);
      return res.status(500).json({ error: 'No se pudo guardar el cambio.' });
    }
  };
}

async function lockAccount(conn, id, currentUser) {
  // Incluye al administrador en el bloqueo para que dos operaciones simultáneas no lo desactiven entre consultas.
  const [accounts] = await conn.query(
    `SELECT id_usuario, rol, estado, archivado_en FROM usuarios
     WHERE id_usuario IN (?) AND contrasena_cifrada <> ? ORDER BY id_usuario FOR UPDATE`,
    [[id, currentUser.id], DEMO_SEED_HASH]
  );
  const actor = accounts.find((account) => account.id_usuario === currentUser.id);
  if (actor?.rol !== 'Administrador' || actor.estado !== 'activo' || actor.archivado_en) {
    throw new EditError(403, 'Tu cuenta ya no tiene acceso de administrador.');
  }
  const target = accounts.find((account) => account.id_usuario === id);
  if (!target || target.archivado_en) throw new EditError(404, 'La cuenta ya no está disponible.');
  return target;
}

router.patch('/usuarios/:id', admin, operation(async (conn, id, body, user) => {
  const nombre = required(body.nombres, 120, 'el nombre');
  const estado = oneOf(body.estado, ['activo', 'inactivo'], 'un estado válido');
  if (id === user.id && estado === 'inactivo') throw new EditError(409, 'Otra cuenta administradora puede desactivar tu cuenta.');
  const current = await lockAccount(conn, id, user);
  const revision = Number(current.estado !== estado);
  await change(conn,
    'UPDATE usuarios SET nombres = ?, estado = ?, version_sesion = version_sesion + ? WHERE id_usuario = ?',
    [nombre, estado, revision, id]
  );
  if (OWNER_ROLES.includes(current.rol)) {
    await conn.query('UPDATE propietarios SET nombres = ? WHERE id_usuario = ?', [nombre, id]);
  } else {
    await conn.query('UPDATE usuarios SET especialidad = ?, turno = ? WHERE id_usuario = ?',
      [text(body.especialidad, 100) || null, text(body.turno, 60) || null, id]);
  }
}));

router.delete('/usuarios/:id', admin, operation(async (conn, id, _body, user) => {
  if (id === user.id) throw new EditError(409, 'Otra cuenta administradora puede archivar tu cuenta.');
  await lockAccount(conn, id, user);
  await change(conn,
    "UPDATE usuarios SET estado = 'inactivo', archivado_en = NOW(), version_sesion = version_sesion + 1 WHERE id_usuario = ?",
    [id]
  );
}));

router.post('/usuarios/:id/recuperacion', admin, operation(async (conn, id) => {
  const account = await row(conn,
    `SELECT id_usuario, correo, version_sesion FROM usuarios WHERE id_usuario = ?
     AND estado = 'activo' AND archivado_en IS NULL AND contrasena_cifrada <> ?`,
    [id, DEMO_SEED_HASH]
  );
  const result = await requestPasswordResetCode(account.correo.trim().toLowerCase(), account);
  if (result.status >= 400) throw new EditError(result.status, result.message);
  return { success: true, message: 'Se envió un código de recuperación al correo de la cuenta.' };
}, false));

async function lockPet(conn, id, user) {
  const pet = await row(conn,
    'SELECT id_mascota, id_propietario FROM mascotas WHERE id_mascota = ? AND archivado_en IS NULL FOR UPDATE',
    [id]
  );
  if (OWNER_ROLES.includes(user.rol) && user.id_propietario !== pet.id_propietario) {
    throw new EditError(404, 'El registro ya no está disponible.');
  }
}

router.patch('/mascotas/:id', petAccess, operation(async (conn, id, body, user) => {
  const nombre = required(body.nombre, 80, 'el nombre de la mascota');
  const sexo = body.sexo ? oneOf(body.sexo, ['Macho', 'Hembra'], 'el sexo') : null;
  await lockPet(conn, id, user);
  await change(conn,
    'UPDATE mascotas SET nombre = ?, sexo = COALESCE(?, sexo), edad = ?, color = ?, alergias = ? WHERE id_mascota = ?',
    [nombre, sexo, text(body.edad, 50) || null, text(body.color, 80) || null, text(body.alergias, 500) || null, id]
  );
}));

router.delete('/mascotas/:id', petAccess, operation(async (conn, id, _body, user) => {
  await lockPet(conn, id, user);
  await change(conn, 'UPDATE mascotas SET archivado_en = NOW(), modo_extraviado = 0 WHERE id_mascota = ?', [id]);
  await conn.query("UPDATE alertas_rescate_gps SET estado = 'resuelta' WHERE id_mascota = ? AND estado = 'activa'", [id]);
  await conn.query('UPDATE recordatorios SET archivado_en = NOW() WHERE id_mascota = ? AND archivado_en IS NULL', [id]);
}));

router.patch('/propietarios/:id', admin, operation(async (conn, id, body) => {
  const nombres = required(body.nombres, 120, 'el nombre del propietario');
  const direccion = required(body.direccion, 255, 'la dirección');
  const telefono = normalizePhone(body.telefono);
  if (!/^519\d{8}$/.test(telefono)) throw new EditError(400, 'Ingresa un celular peruano válido.');
  const owner = await row(conn, 'SELECT id_usuario, telefono FROM propietarios WHERE id_propietario = ? FOR UPDATE', [id]);
  await change(conn, 'UPDATE propietarios SET nombres = ?, telefono = ?, direccion = ? WHERE id_propietario = ?',
    [nombres, telefono, direccion, id]);
  if (owner.id_usuario) {
    await conn.query('UPDATE usuarios SET nombres = ?, telefono = ?, direccion = ? WHERE id_usuario = ?',
      [nombres, telefono, direccion, owner.id_usuario]);
  }
  if (owner.telefono !== telefono) {
    await conn.query(
      `UPDATE recordatorios SET telefono_destino = ? WHERE id_propietario = ? AND telefono_destino = ?
       AND archivado_en IS NULL AND estado = 'Programado'`, [telefono, id, owner.telefono]
    );
  }
}));

router.delete('/propietarios/:id', admin, operation(async (conn, id) => {
  const owner = await row(conn, 'SELECT id_usuario FROM propietarios WHERE id_propietario = ? FOR UPDATE', [id]);
  const [[linked]] = await conn.query(
    `SELECT EXISTS(SELECT 1 FROM mascotas WHERE id_propietario = ?) AS mascotas,
            EXISTS(SELECT 1 FROM recordatorios WHERE id_propietario = ?) AS recordatorios,
            EXISTS(SELECT 1 FROM historial_mensajes WHERE id_propietario = ?) AS mensajes`,
    [id, id, id]
  );
  if (owner.id_usuario || linked.mascotas || linked.recordatorios || linked.mensajes) {
    throw new EditError(409, 'El perfil está vinculado a una cuenta o tiene historial en la clínica.');
  }
  await change(conn, 'DELETE FROM propietarios WHERE id_propietario = ?', [id]);
}));

router.patch('/consultas/:id', admin, operation(async (conn, id, body) => {
  const reason = required(body.reason, 255, 'el motivo de consulta');
  const diagnostico = required(body.diagnostico, 2000, 'el diagnóstico');
  const estado = oneOf(body.status, ['waiting', 'progress', 'done'], 'un estado válido');
  await change(conn,
    `UPDATE consultas_historial SET motivo_consulta = ?, diagnostico = ?, tratamiento_receta = ?, estado = ?
     WHERE id_consulta = ? AND archivado_en IS NULL`,
    [reason, diagnostico, text(body.tratamiento_receta, 2000) || null, estado, id]
  );
}));

router.delete('/consultas/:id', admin, operation(async (conn, id) => {
  await change(conn, 'UPDATE consultas_historial SET archivado_en = NOW() WHERE id_consulta = ? AND archivado_en IS NULL', [id]);
}));

router.patch('/vacunas/:id', admin, operation(async (conn, id, body) => {
  const { fecha_aplicacion: applied, fecha_proximo_refuerzo: next } = body;
  if (!validDay(applied) || !validDay(next) || applied > clinicToday() || next < applied) {
    throw new EditError(400, 'Revisa la fecha de aplicación y la fecha de refuerzo.');
  }
  const vaccine = await row(conn,
    `SELECT cv.vacuna, m.nombre, DATE_FORMAT(cv.fecha_proximo_refuerzo, '%Y-%m-%d') AS refuerzo
     FROM carnet_vacunacion cv JOIN mascotas m ON m.id_mascota = cv.id_mascota
     WHERE cv.id_vacunacion = ? AND cv.archivado_en IS NULL FOR UPDATE`, [id]);
  const status = vaccineStatus(daysBetween(clinicToday(), next));
  await change(conn,
    `UPDATE carnet_vacunacion SET fecha_aplicacion = ?, fecha_proximo_refuerzo = ?, estado_dosis = ?, observaciones = ?
     WHERE id_vacunacion = ?`, [applied, next, status, text(body.observaciones, 255) || null, id]);
  if (vaccine.refuerzo !== next) {
    await conn.query(
      `UPDATE recordatorios SET mensaje = ?, generado_por_ia = 0,
         fecha_programada = GREATEST(NOW(), TIMESTAMP(DATE_SUB(?, INTERVAL 3 DAY), '09:00:00'))
       WHERE id_vacunacion = ? AND estado = 'Programado' AND archivado_en IS NULL`,
      [`Clínica Huellas PetID. El próximo refuerzo de ${vaccine.vacuna} para ${vaccine.nombre} es el ${next}.`, next, id]
    );
  }
}));

router.delete('/vacunas/:id', admin, operation(async (conn, id) => {
  const vaccine = await row(conn,
    'SELECT id_lote FROM carnet_vacunacion WHERE id_vacunacion = ? AND archivado_en IS NULL FOR UPDATE', [id]);
  if (vaccine.id_lote) {
    const [stock] = await conn.query(
      'UPDATE lotes_vacunas SET dosis_disponibles = dosis_disponibles + 1 WHERE id_lote = ? AND dosis_disponibles < dosis_iniciales',
      [vaccine.id_lote]
    );
    if (!stock.affectedRows) throw new EditError(409, 'El inventario del lote requiere revisión antes de anular esta vacuna.');
  }
  await change(conn, 'UPDATE carnet_vacunacion SET archivado_en = NOW() WHERE id_vacunacion = ?', [id]);
  await conn.query('UPDATE recordatorios SET archivado_en = NOW() WHERE id_vacunacion = ? AND archivado_en IS NULL', [id]);
}));

router.patch('/lotes-vacunas/:id', admin, operation(async (conn, id, body) => {
  const { fecha_vencimiento: vence } = body;
  const dosis = Number(body.dosis_iniciales);
  if (!validDay(vence) || !Number.isSafeInteger(dosis) || dosis < 1 || dosis > 1000000) {
    throw new EditError(400, 'Ingresa una fecha de vencimiento y una cantidad válidas.');
  }
  const lote = await row(conn,
    'SELECT vacuna, lote_fabricante, dosis_iniciales, dosis_disponibles FROM lotes_vacunas WHERE id_lote = ? FOR UPDATE', [id]);
  const usadas = lote.dosis_iniciales - lote.dosis_disponibles;
  if (dosis < usadas) throw new EditError(409, `Ya se aplicaron ${usadas} dosis de este lote.`);
  const vacuna = required(body.vacuna, 120, 'la vacuna');
  const loteFabricante = required(body.lote_fabricante, 60, 'el código del lote');
  if (vacuna !== lote.vacuna || loteFabricante !== lote.lote_fabricante) {
    const [[used]] = await conn.query('SELECT EXISTS(SELECT 1 FROM carnet_vacunacion WHERE id_lote = ?) AS vinculado', [id]);
    if (used.vinculado) throw new EditError(409, 'La vacuna y el código del lote ya figuran en el historial clínico.');
  }
  await change(conn,
    'UPDATE lotes_vacunas SET vacuna = ?, lote_fabricante = ?, fecha_vencimiento = ?, dosis_iniciales = ?, dosis_disponibles = ? WHERE id_lote = ?',
    [vacuna, loteFabricante, vence, dosis, dosis - usadas, id]);
}));

router.delete('/lotes-vacunas/:id', admin, operation(async (conn, id) => {
  await row(conn, 'SELECT id_lote FROM lotes_vacunas WHERE id_lote = ? FOR UPDATE', [id]);
  const [[used]] = await conn.query('SELECT EXISTS(SELECT 1 FROM carnet_vacunacion WHERE id_lote = ?) AS vinculado', [id]);
  if (used.vinculado) throw new EditError(409, 'Este lote ya figura en el historial de vacunación.');
  await change(conn, 'DELETE FROM lotes_vacunas WHERE id_lote = ?', [id]);
}));

router.patch('/recordatorios/:id', admin, operation(async (conn, id, body) => {
  const fecha = body.fecha_programada;
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(fecha) || !validDay(fecha.slice(0, 10))) {
    throw new EditError(400, 'Ingresa una fecha y hora válidas.');
  }
  const reminder = await row(conn, 'SELECT estado FROM recordatorios WHERE id_recordatorio = ? AND archivado_en IS NULL FOR UPDATE', [id]);
  if (reminder.estado === 'Enviado') throw new EditError(409, 'El historial de un mensaje enviado queda registrado.');
  await change(conn,
    "UPDATE recordatorios SET asunto = ?, mensaje = ?, fecha_programada = ?, estado = 'Programado', intentos = 0, ultimo_error = NULL WHERE id_recordatorio = ?",
    [required(body.asunto, 150, 'el asunto'), required(body.mensaje, 2000, 'el mensaje'), fecha.replace('T', ' ') + ':00', id]
  );
}));

router.delete('/recordatorios/:id', admin, operation(async (conn, id) => {
  await change(conn, 'UPDATE recordatorios SET archivado_en = NOW() WHERE id_recordatorio = ? AND archivado_en IS NULL', [id]);
}));

module.exports = router;
