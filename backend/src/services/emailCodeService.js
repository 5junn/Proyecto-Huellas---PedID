const { createHmac, randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const db = require('../db');
const { getSigningSecret } = require('../utils/security');
const { sendThroughExternalProvider } = require('./messagingService');
const { emailProvider, gmailConfigured } = require('./gmailEmail');
const { registrationEmail, passwordResetEmail } = require('../templates/registrationEmail');

const MAX_ATTEMPTS = 5;
const RESEND_DELAY_SECONDS = 60;
const DELIVERY_RETRY_SECONDS = 20;
const DELIVERY_UNAVAILABLE = 'Por ahora no pudimos enviar el código. Si el problema continúa, comunícate con la clínica.';

const REGISTRATION = {
  scope: 'registro',
  table: 'verificaciones_registro',
  template: registrationEmail,
};
const RECOVERY_CODE = {
  scope: 'recuperacion',
  table: 'verificaciones_recuperacion',
  template: passwordResetEmail,
};

// Firma el código temporal con el secreto del servidor.
function digest(scope, correo, nonce, code, binding) {
  const data = [scope, correo, nonce, code];
  // Preserva los códigos de registro emitidos antes de la actualización.
  if (binding !== undefined) data.push(binding);
  return createHmac('sha256', getSigningSecret())
    .update(JSON.stringify(data))
    .digest();
}

function emailCodesConfigured() {
  const provider = emailProvider();
  if (provider === 'gmail') return gmailConfigured();
  return provider === 'resend' && Boolean(process.env.RESEND_API_KEY?.trim() && process.env.EMAIL_FROM?.trim());
}

function logDeliveryFailure(scope, error) {
  if (emailProvider() === 'gmail') {
    console.warn(`[Correo ${scope}] ${error.message}`);
    return;
  }
  if (!error.resendStatus) {
    console.warn(`[Correo ${scope}] El envío falló por tiempo de espera, conexión o respuesta inesperada de Resend.`);
    return;
  }
  console.warn(`[Correo ${scope}] Resend rechazó el envío (HTTP ${error.resendStatus}${error.resendName ? `, ${error.resendName}` : ''}).`);
  const sender = process.env.EMAIL_FROM;
  if (error.resendStatus === 403 && /onboarding@resend\.dev/i.test(sender)) {
    console.warn('[Correo] El remitente de prueba solo envía al correo de la cuenta de Resend. Configura EMAIL_FROM con una dirección de tu dominio verificado.');
  } else if (error.resendStatus === 401 || error.resendStatus === 403) {
    console.warn('[Correo] Revisa los permisos de RESEND_API_KEY y que EMAIL_FROM use un dominio verificado.');
  }
}

async function requestEmailCode({ scope, table, template }, correo, binding) {
  if (!emailCodesConfigured()) {
    const provider = emailProvider();
    const settings = provider === 'gmail' ? 'GMAIL_USER y GMAIL_APP_PASSWORD' : 'RESEND_API_KEY y EMAIL_FROM';
    console.warn(provider === 'gmail' || provider === 'resend'
      ? `[Correo ${scope}] Configura ${settings} en backend/.env o en el entorno del servidor.`
      : `[Correo ${scope}] EMAIL_PROVIDER admite los valores gmail y resend.`);
    return { status: 503, message: DELIVERY_UNAVAILABLE, retryAfterSeconds: DELIVERY_RETRY_SECONDS };
  }

  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const nonce = randomBytes(16).toString('hex');
  const codeHash = digest(scope, correo, nonce, code, binding).toString('hex');

  const waitSeconds = await db.withTransaction(async (conn) => {
    await conn.query(
      `INSERT INTO ${table} (correo, vence_en) VALUES (?, NOW()) ON DUPLICATE KEY UPDATE correo = correo`,
      [correo]
    );
    const [[row]] = await conn.query(
      `SELECT TIMESTAMPDIFF(SECOND, NOW(), reenviar_en) AS espera FROM ${table} WHERE correo = ? FOR UPDATE`,
      [correo]
    );
    if (row.espera > 0) return row.espera;

    // La reserva dura más que el tiempo máximo de envío del proveedor.
    await conn.query(
      `UPDATE ${table} SET envio_nonce = ?, reenviar_en = NOW() + INTERVAL 30 SECOND WHERE correo = ?`,
      [nonce, correo]
    );
    return 0;
  });

  if (waitSeconds > 0) {
    return { status: 429, message: 'Espera antes de pedir otro código.', retryAfterSeconds: waitSeconds };
  }

  try {
    await sendThroughExternalProvider({ canal: 'Correo', toEmail: correo, ...template(code) });
  } catch (error) {
    logDeliveryFailure(scope, error);
    // Un rechazo no invalida el último código que sí se envió.
    await db.queryAsync(
      `UPDATE ${table} SET envio_nonce = NULL, reenviar_en = NOW() + INTERVAL ? SECOND
       WHERE correo = ? AND envio_nonce = ?`,
      [DELIVERY_RETRY_SECONDS, correo, nonce]
    );
    return { status: 503, message: DELIVERY_UNAVAILABLE, retryAfterSeconds: DELIVERY_RETRY_SECONDS };
  }

  const [issued] = await db.queryAsync(
    `UPDATE ${table}
     SET nonce = ?, codigo_hash = ?, intentos = 0, vence_en = NOW() + INTERVAL 10 MINUTE,
         reenviar_en = NOW() + INTERVAL ? SECOND, envio_nonce = NULL
     WHERE correo = ? AND envio_nonce = ?`,
    [nonce, codeHash, RESEND_DELAY_SECONDS, correo, nonce]
  );
  if (!issued.affectedRows) {
    return { status: 409, message: 'El envío anterior cambió mientras se solicitaba el código. Si ya confirmaste tu cuenta, inicia sesión.' };
  }

  await db.queryAsync(
    `DELETE FROM ${table} WHERE vence_en < NOW() - INTERVAL 1 DAY
     AND (reenviar_en IS NULL OR reenviar_en <= NOW()) LIMIT 100`
  ).catch((error) => console.warn('[Correo] No se limpiaron los códigos vencidos.', error.code || error.name));
  return {
    status: 202,
    message: 'Enviamos un código al correo indicado. Vence en 10 minutos.',
    retryAfterSeconds: RESEND_DELAY_SECONDS,
  };
}

// El llamador consume el código dentro de la misma transacción que actualiza la cuenta.
async function verifyEmailCode({ scope, table }, conn, correo, code, binding) {
  const [[row]] = await conn.query(
    `SELECT nonce, codigo_hash, intentos, vence_en > NOW() AS vigente
     FROM ${table} WHERE correo = ? FOR UPDATE`,
    [correo]
  );
  if (!row?.vigente || !row.codigo_hash || row.intentos >= MAX_ATTEMPTS) return false;

  const expected = Buffer.from(row.codigo_hash, 'hex');
  if (expected.length === 32 && timingSafeEqual(digest(scope, correo, row.nonce, code, binding), expected)) return true;

  await conn.query(`UPDATE ${table} SET intentos = intentos + 1 WHERE correo = ?`, [correo]);
  return false;
}

function accountBinding(account) {
  return `${account.id_usuario}:${account.version_sesion}`;
}

module.exports = {
  emailCodesConfigured,
  RESEND_DELAY_SECONDS,
  requestRegistrationCode: (correo) => requestEmailCode(REGISTRATION, correo),
  verifyRegistrationCode: (conn, correo, code) => verifyEmailCode(REGISTRATION, conn, correo, code),
  requestPasswordResetCode: (correo, account) => requestEmailCode(RECOVERY_CODE, correo, accountBinding(account)),
  verifyPasswordResetCode: (conn, correo, code, account) => verifyEmailCode(RECOVERY_CODE, conn, correo, code, accountBinding(account)),
};
