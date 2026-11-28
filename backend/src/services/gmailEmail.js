const nodemailer = require('nodemailer');
const { isValidEmail } = require('../utils/security');

const SMTP_TIMEOUT_MS = 12_000;

function emailProvider() {
  return process.env.EMAIL_PROVIDER?.trim().toLowerCase() || 'resend';
}

function gmailCredentials() {
  const user = process.env.GMAIL_USER?.trim();
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '');
  return isValidEmail(user) && pass ? { user, pass } : null;
}

function gmailConfigured() {
  return Boolean(gmailCredentials());
}

async function sendGmail({ toEmail, subject, text, html }) {
  const auth = gmailCredentials();
  if (!auth) throw new Error('Configura GMAIL_USER y GMAIL_APP_PASSWORD para enviar correo.');
  if (!isValidEmail(toEmail)) throw new Error('Ingresa un destinatario de correo válido.');

  const mailer = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  let info;
  try {
    info = await mailer.sendMail({
      from: { name: 'Huellas PetID', address: auth.user },
      to: { address: toEmail.trim() },
      subject,
      text,
      html,
      signal: AbortSignal.timeout(SMTP_TIMEOUT_MS),
    });
  } catch (cause) {
    if (cause.code === 'EAUTH') {
      throw new Error('Gmail rechazó la autenticación SMTP. Revisa el correo remitente y su contraseña de aplicación.');
    }
    const status = Number.isInteger(cause.responseCode) && cause.responseCode >= 400 && cause.responseCode <= 599
      ? ` (SMTP ${cause.responseCode})` : '';
    throw new Error(`Gmail no pudo aceptar el correo${status}. Revisa la conexión SMTP y los límites de la cuenta.`);
  }
  if (info?.accepted?.length !== 1 || !info.messageId) {
    throw new Error('Gmail no confirmó la aceptación del correo.');
  }
  return {
    ok: true,
    providerName: 'Gmail SMTP',
    providerMessageId: info.messageId,
    external: true,
  };
}

module.exports = { emailProvider, gmailConfigured, sendGmail };
