const express = require('express');
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const db = require('../db');
const {
  DEMO_SEED_HASH,
  hashPassword,
  verifyPassword,
  signToken,
  normalizePhone,
  sanitizeText,
  isValidEmail,
} = require('../utils/security');
const { sendWelcomeMessage } = require('../services/messagingService');
const {
  emailCodesConfigured, RESEND_DELAY_SECONDS, requestRegistrationCode, verifyRegistrationCode,
  requestPasswordResetCode, verifyPasswordResetCode,
} = require('../services/emailCodeService');

const {
  STAFF_ROLES, OWNER_ROLES, RECEPTION_ROLES,
  findActiveUser, publicUser, requireSession, allowRoles,
} = require('../utils/session');

function createSession(usuario, revision = 0) {
  return { success: true, token: signToken({ id: usuario.id, sessionVersion: 2, revision }), usuario };
}

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 15,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Demasiados intentos. Intenta de nuevo en unos minutos.' },
});

const CODE_WINDOW_MS = 15 * 60_000;
function sendCodeLimit(req, res) {
  const resetAt = req.rateLimit?.resetTime?.getTime() ?? Date.now() + CODE_WINDOW_MS;
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  return res.set('Retry-After', String(retryAfterSeconds)).status(429).json({
    message: 'Podrás pedir otro código cuando termine la espera.',
    retryAfterSeconds,
  });
}

const codeLimitOptions = {
  windowMs: CODE_WINDOW_MS,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: sendCodeLimit,
};
const codeLimiter = [
  rateLimit({ ...codeLimitOptions, limit: 30, identifier: 'intentos-codigo' }),
  rateLimit({ ...codeLimitOptions, limit: 8, identifier: 'envios-codigo', skipFailedRequests: true }),
];

router.post('/register/code', codeLimiter, async (req, res) => {
  try {
    const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
    if (!isValidEmail(correo)) {
      return res.status(400).json({ message: 'Ingresa un correo electrónico válido.' });
    }
    const result = await requestRegistrationCode(correo);
    const { status, message, retryAfterSeconds } = result;
    if (status >= 400 && retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    return res.status(status).json({ message, retryAfterSeconds });
  } catch (err) {
    console.error('[Auth Registro: código]', err.code || err.name);
    return res.status(500).json({ message: 'No se pudo preparar el código. Intenta de nuevo.' });
  }
});

function matchingRecoveryAccount(account, correo) {
  return account?.correo.trim().toLowerCase() === correo &&
    account.contrasena_cifrada !== DEMO_SEED_HASH;
}

router.post('/password-reset/code', codeLimiter, async (req, res) => {
  const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
  if (!isValidEmail(correo)) {
    return res.status(400).json({ message: 'Ingresa un correo electrónico válido.' });
  }
  if (!emailCodesConfigured()) {
    return res.status(503).json({ message: 'La recuperación por correo no está disponible en este momento.' });
  }
  try {
    const account = await findActiveUser('correo', correo);
    if (matchingRecoveryAccount(account, correo)) {
      // La respuesta pública es la misma aunque el proveedor tarde o el correo no exista.
      void requestPasswordResetCode(correo, account)
        .catch((error) => console.error('[Auth Recuperación: código]', error.code || error.name));
    }
    return res.status(202).json({
      message: 'Si hay una cuenta activa con ese correo, recibirás un código válido por 10 minutos.',
      retryAfterSeconds: RESEND_DELAY_SECONDS,
    });
  } catch (error) {
    console.error('[Auth Recuperación: solicitud]', error.code || error.name);
    return res.status(503).json({ message: 'No se pudo iniciar la recuperación. Intenta de nuevo.' });
  }
});

router.post('/password-reset', authLimiter, async (req, res) => {
  const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
  const { codigo, password } = req.body || {};
  if (!isValidEmail(correo) || typeof codigo !== 'string' || !/^\d{6}$/.test(codigo)) {
    return res.status(400).json({ message: 'Ingresa tu correo y el código de seis dígitos.' });
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    return res.status(400).json({ message: 'Elige una contraseña de 12 a 128 caracteres.' });
  }
  try {
    const changed = await db.withTransaction(async (conn) => {
      const [[account]] = await conn.query(
        `SELECT id_usuario, correo, contrasena_cifrada, version_sesion
         FROM usuarios WHERE correo = ? AND estado = 'activo' AND archivado_en IS NULL LIMIT 1 FOR UPDATE`,
        [correo]
      );
      if (!matchingRecoveryAccount(account, correo)) return false;
      if (!await verifyPasswordResetCode(conn, correo, codigo, account)) return false;

      await conn.query(
        'UPDATE usuarios SET contrasena_cifrada = ?, version_sesion = version_sesion + 1 WHERE id_usuario = ?',
        [hashPassword(password), account.id_usuario]
      );
      await conn.query('DELETE FROM verificaciones_recuperacion WHERE correo = ?', [correo]);
      return true;
    });
    if (!changed) {
      return res.status(400).json({ message: 'Código incorrecto, vencido o con demasiados intentos. Puedes solicitar otro.' });
    }
    return res.json({ message: 'Tu contraseña se actualizó. Ya puedes iniciar sesión.' });
  } catch (error) {
    console.error('[Auth Recuperación: confirmación]', error.code || error.name);
    return res.status(500).json({ message: 'No se pudo actualizar la contraseña. Intenta de nuevo.' });
  }
});

router.get('/me', requireSession, (req, res) => res.json({ usuario: req.user }));

router.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'auth-service' });
});

/**
 * POST /api/auth/register
 * Registra un nuevo Propietario en `usuarios` y `propietarios`, y envía mensaje automático de bienvenida.
 */
router.post('/register', authLimiter, async (req, res) => {
  try {
    const nombres = sanitizeText(req.body?.nombres, 120);
    const dni = sanitizeText(req.body?.dni, 20);
    const telefonoRaw = sanitizeText(req.body?.telefono, 30);
    const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
    const direccion = sanitizeText(req.body?.direccion || 'Lima, Perú', 255);
    const password = req.body?.password;

    if (!nombres || nombres.length < 3) {
      return res.status(400).json({ message: 'Ingresa tu nombre completo (mínimo 3 caracteres).' });
    }
    if (!/^\d{8}$/.test(dni)) {
      return res.status(400).json({ message: 'El DNI debe tener exactamente 8 dígitos numéricos.' });
    }
    const telefonoStored = normalizePhone(telefonoRaw);
    if (!/^519\d{8}$/.test(telefonoStored)) {
      return res.status(400).json({ message: 'Ingresa un número celular peruano válido.' });
    }
    if (!isValidEmail(correo)) {
      return res.status(400).json({ message: 'Ingresa un correo electrónico válido.' });
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 128 || password === 'password123') {
      return res.status(400).json({ message: 'Elige una contraseña de 8 a 128 caracteres distinta de la clave de demostración.' });
    }

    const code = req.body?.codigo;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ message: 'Ingresa el código de seis dígitos que recibiste por correo.' });
    }

    const created = await db.withTransaction(async (conn) => {
      if (!await verifyRegistrationCode(conn, correo, code)) return null;
      const [existingUser] = await conn.query(
        'SELECT id_usuario FROM usuarios WHERE correo = ? LIMIT 1',
        [correo]
      );
      if (existingUser.length > 0) {
        const err = new Error('Ya existe una cuenta registrada con este correo electrónico.');
        err.status = 409;
        throw err;
      }

      const [existingProfiles] = await conn.query(
        'SELECT id_propietario, id_usuario, dni, correo FROM propietarios WHERE dni = ? OR correo = ? FOR UPDATE',
        [dni, correo]
      );
      const [profile] = existingProfiles;
      if (profile && (existingProfiles.length !== 1 || profile.id_usuario != null ||
          profile.dni !== dni || profile.correo?.trim().toLowerCase() !== correo)) {
        const err = new Error('El DNI o correo está asociado a otro perfil. Comunícate con la clínica.');
        err.status = 409;
        throw err;
      }

      const [userRes] = await conn.query(
        `INSERT INTO usuarios (nombres, correo, contrasena_cifrada, rol, dni, telefono, direccion, estado)
         VALUES (?, ?, ?, 'Propietario', ?, ?, ?, 'activo')`,
        [nombres, correo, hashPassword(password), dni, telefonoStored, direccion]
      );
      const idUsuario = userRes.insertId;

      let idPropietario = profile?.id_propietario;
      if (idPropietario) {
        await conn.query(
          'UPDATE propietarios SET id_usuario = ?, telefono = ?, direccion = ? WHERE id_propietario = ?',
          [idUsuario, telefonoStored, direccion, idPropietario]
        );
      } else {
        const [propRes] = await conn.query(
          `INSERT INTO propietarios (id_usuario, nombres, dni, telefono, correo, direccion)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [idUsuario, nombres, dni, telefonoStored, correo, direccion]
        );
        idPropietario = propRes.insertId;
      }
      await conn.query('DELETE FROM verificaciones_registro WHERE correo = ?', [correo]);

      return {
        id_usuario: idUsuario,
        id_propietario: idPropietario,
        nombres,
        dni,
        telefono: telefonoStored,
        correo,
        direccion,
        rol: 'Propietario',
      };
    });

    if (!created) {
      return res.status(400).json({ message: 'Código incorrecto, vencido o con demasiados intentos. Puedes solicitar otro.' });
    }

    // Disparar mensaje automático de bienvenida al teléfono registrado (no bloqueante si falla proveedor)
    let welcomeStatus = null;
    try {
      welcomeStatus = await sendWelcomeMessage({
        id_propietario: created.id_propietario,
        nombres: created.nombres,
        telefono: created.telefono,
        correo: created.correo,
      });
    } catch (msgErr) {
      console.warn('[Auth Register] No se pudo enviar bienvenida automática:', msgErr.message);
    }

    return res.status(201).json({
      ...createSession({
        id: created.id_usuario,
        id_propietario: created.id_propietario,
        nombres: created.nombres,
        correo: created.correo,
        dni: created.dni,
        telefono: created.telefono,
        direccion: created.direccion,
        rol: created.rol,
      }),
      message: 'Cuenta de propietario registrada en la base de datos con éxito.',
      bienvenida_enviada: Boolean(welcomeStatus?.success),
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ message: err.message });
    }
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Ya existe una cuenta con este DNI o correo.' });
    }
    console.error('[Auth Register]', err.code || err.name);
    return res.status(500).json({ message: 'Error interno al registrar propietario.' });
  }
});

/**
 * POST /api/auth/login
 * Autentica personal clínico o propietarios contra MySQL.
 */
router.post('/login', authLimiter, async (req, res) => {
  try {
    const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
    const password = req.body?.password;
    const portal = sanitizeText(req.body?.portal, 30);

    if (portal && !['staff', 'usuario'].includes(portal)) {
      return res.status(400).json({ message: 'Portal de acceso inválido.' });
    }

    const userRow = await findActiveUser('correo', correo);
    if (!userRow || !verifyPassword(password, userRow.contrasena_cifrada)) {
      return res.status(401).json({ message: 'Correo o contraseña incorrectos.' });
    }

    const usuario = publicUser(userRow);
    const portalRoles = portal === 'staff' ? STAFF_ROLES : OWNER_ROLES;
    if (!portalRoles.includes(usuario.rol)) {
      return res.status(403).json({ message: 'Esta cuenta pertenece al otro portal de Huellas PetID.' });
    }
    if (OWNER_ROLES.includes(usuario.rol) && !usuario.id_propietario) {
      return res.status(403).json({ message: 'Tu cuenta aún no está vinculada a un perfil de propietario.' });
    }

    return res.json(createSession(usuario, userRow.version_sesion));
  } catch (err) {
    console.error('[Auth Login]', err.code || err.name);
    return res.status(500).json({ message: 'Error al iniciar sesión.' });
  }
});

/**
 * GET /api/auth/propietarios
 * Lista todos los propietarios registrados en la BD con sus mascotas asociadas.
 */
router.get('/propietarios', requireSession, allowRoles(RECEPTION_ROLES), async (req, res) => {
  try {
    const [propietarios] = await db.queryAsync(
      `SELECT p.*, owner.estado AS cuenta_estado,
        GROUP_CONCAT(CONCAT(m.nombre, COALESCE(CONCAT(' (', COALESCE(r.nombre_raza, m.raza, m.especie, r.especie), ')'), ''))
                     SEPARATOR ' | ') AS mascotas_texto,
        COUNT(m.id_mascota) AS total_mascotas
       FROM propietarios p
       LEFT JOIN usuarios owner ON owner.id_usuario = p.id_usuario AND owner.rol = 'Propietario'
       LEFT JOIN mascotas m ON m.id_propietario = p.id_propietario AND m.archivado_en IS NULL
       LEFT JOIN razas r ON r.id_raza = m.id_raza
       GROUP BY p.id_propietario
       ORDER BY p.id_propietario DESC`
    );

    const formatted = propietarios.map((p) => ({
      ...p,
      mascotas: p.mascotas_texto ? p.mascotas_texto.split(' | ') : [],
    }));
    res.json(formatted);
  } catch (err) {
    console.error('[Propietarios GET] Error:', err);
    res.status(500).json({ message: 'Error al consultar propietarios.' });
  }
});

// Admisión clínica. El propietario puede vincular después su cuenta verificando el mismo correo y DNI.
router.post('/propietarios', requireSession, allowRoles(RECEPTION_ROLES), async (req, res) => {
  try {
    const nombres = sanitizeText(req.body?.nombres, 120);
    const dni = sanitizeText(req.body?.dni, 20);
    const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
    const telefono = normalizePhone(req.body?.telefono);
    const direccion = sanitizeText(req.body?.direccion, 255);
    if (nombres.length < 3 || !/^\d{8}$/.test(dni) || !isValidEmail(correo) ||
        !/^519\d{8}$/.test(telefono) || !direccion) {
      return res.status(400).json({ message: 'Ingresa el nombre, DNI de 8 dígitos, correo, celular peruano y dirección del propietario.' });
    }
    const [created] = await db.queryAsync(
      `INSERT INTO propietarios (nombres, dni, correo, telefono, direccion)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM usuarios WHERE correo = ?)`,
      [nombres, dni, correo, telefono, direccion, correo]
    );
    if (!created.affectedRows) {
      return res.status(409).json({ message: 'Este correo ya tiene una cuenta. Busca al propietario en el directorio.' });
    }
    return res.status(201).json({ id_propietario: created.insertId, nombres });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Ya existe un perfil con este DNI o correo.' });
    }
    console.error('[Propietarios POST]', err.code || err.name);
    return res.status(500).json({ message: 'No se pudo guardar el perfil del propietario.' });
  }
});

// El listado de cuentas no incluye credenciales ni documentos personales.
router.get('/usuarios', requireSession, allowRoles(['Administrador']), async (req, res) => {
  try {
    const [accounts] = await db.queryAsync(
      `SELECT id_usuario AS id, nombres, correo, rol, especialidad, turno, estado
       FROM usuarios WHERE contrasena_cifrada <> ? AND archivado_en IS NULL ORDER BY nombres, id_usuario`,
      [DEMO_SEED_HASH]
    );
    res.json(accounts);
  } catch (err) {
    console.error('[Cuentas GET]', err.code || err.name);
    res.status(500).json({ message: 'Error al consultar las cuentas.' });
  }
});

/**
 * GET /api/auth/staff
 * Lista personal clínico desde MySQL.
 */
router.get('/staff', requireSession, allowRoles(['Administrador']), async (req, res) => {
  try {
    const [staff] = await db.queryAsync(
      `SELECT id_usuario AS id, nombres, correo, rol, especialidad, turno, estado, telefono
       FROM usuarios
       WHERE rol IN ('Administrador', 'Veterinario', 'Recepcionista') AND contrasena_cifrada <> ? AND archivado_en IS NULL
       ORDER BY id_usuario ASC`,
      [DEMO_SEED_HASH]
    );
    res.json(staff);
  } catch (err) {
    console.error('[Staff GET] Error:', err);
    res.status(500).json({ message: 'Error al consultar personal clínico.' });
  }
});

/**
 * POST /api/auth/staff
 * Crea una nueva cuenta de personal clínico en MySQL.
 */
router.post('/staff', requireSession, allowRoles(['Administrador']), async (req, res) => {
  try {
    const nombres = sanitizeText(req.body?.nombres, 120);
    const correo = sanitizeText(req.body?.correo, 120).toLowerCase();
    const rol = req.body?.rol;
    const especialidad = sanitizeText(req.body?.especialidad || 'Atención General', 100);
    const turno = sanitizeText(req.body?.turno || 'Mañana (8:00 - 14:00)', 60);
    const telefono = normalizePhone(req.body?.telefono || '');
    const password = req.body?.password;

    if (!nombres || !isValidEmail(correo)) {
      return res.status(400).json({ message: 'Se requiere nombre completo y correo válido.' });
    }

    if (!STAFF_ROLES.includes(rol) || typeof password !== 'string' ||
        password.length < 12 || password.length > 128 || password === 'password123') {
      return res.status(400).json({ message: 'Selecciona un rol válido y una contraseña de 12 a 128 caracteres.' });
    }

    const passwordHash = hashPassword(password);
    const [result] = await db.queryAsync(
      `INSERT INTO usuarios (nombres, correo, contrasena_cifrada, rol, especialidad, turno, telefono, estado)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'activo')`,
      [nombres, correo, passwordHash, rol, especialidad, turno, telefono || null]
    );

    res.status(201).json({
      id: result.insertId,
      nombres,
      correo,
      rol,
      especialidad,
      turno,
      estado: 'activo',
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Ya existe un usuario con ese correo institucional.' });
    }
    console.error('[Staff POST] Error:', err);
    res.status(500).json({ message: 'Error al crear personal clínico.' });
  }
});

module.exports = router;
