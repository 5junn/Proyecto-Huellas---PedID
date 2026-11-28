const { randomBytes } = require('node:crypto');
const express = require('express');
const router = express.Router();
const db = require('../db');
const { sanitizeText } = require('../utils/security');
const { clinicToday, daysBetween, validDay, vaccineStatus, displayDate } = require('../utils/clinicDates');
const { sendLostPetAlert } = require('../services/messagingService');
const { STAFF_ROLES, OWNER_ROLES, RECEPTION_ROLES, requireSession, allowRoles } = require('../utils/session');

const petAccess = [requireSession, allowRoles([...STAFF_ROLES, ...OWNER_ROLES])];
const ownerScope = (user) => OWNER_ROLES.includes(user.rol) ? user.id_propietario : null;
const OTHER_BREEDS = {
  Conejo: 'Otra raza de conejo',
  Ave: 'Otra raza de ave',
  Otro: 'Otro tipo de mascota',
};

function mapSpeciesToDb(especie) {
  const s = String(especie || '').toLowerCase();
  if (s.includes('fel') || s.includes('gato')) return 'Felino';
  if (s.includes('conejo')) return 'Conejo';
  if (s.includes('ave')) return 'Ave';
  if (s.includes('otro')) return 'Otro';
  return 'Canino';
}

function parseWeightKg(peso) {
  if (peso === null || peso === undefined || peso === '') return null;
  const num = Number(String(peso).trim().replace(/ kg$/i, '').replace(',', '.'));
  return Number.isFinite(num) && num > 0 && num <= 999.99 ? num : null;
}

const VACCINE_DATES = `DATE_FORMAT(fecha_aplicacion, '%Y-%m-%d') AS aplicada_el,
  DATE_FORMAT(fecha_proximo_refuerzo, '%Y-%m-%d') AS refuerzo_el`;
const VACCINE_LABELS = { 'por-vencer': 'Por vencer', vencida: 'Vencida', 'al-dia': 'Vigente' };

function formatVaccine(row, today) {
  const status = validDay(row.refuerzo_el) ? vaccineStatus(daysBetween(today, row.refuerzo_el)) : null;
  return {
    nombre: row.vacuna,
    fecha: validDay(row.aplicada_el) ? displayDate.format(new Date(row.aplicada_el)) : 'Sin fecha registrada',
    proxima: status ? displayDate.format(new Date(row.refuerzo_el)) : 'Sin fecha registrada',
    estado: VACCINE_LABELS[status] || 'Sin refuerzo registrado',
    vet: row.veterinario_nombre || 'Sin profesional registrado',
    estado_dosis: status,
    fecha_proximo_refuerzo: row.refuerzo_el,
  };
}

/**
 * 1. GET /api/mascotas
 * Obtiene todas las mascotas con su propietario, raza y vacunas del carnet.
 */
router.get('/', petAccess, async (req, res) => {
  try {
    const correoFilter = sanitizeText(req.query.correo, 120).toLowerCase();
    const especieFilter = sanitizeText(req.query.especie, 40);
    const propIdFilter = ownerScope(req.user) || (Number(req.query.propietarioId) || null);

    let sql = `
      SELECT
        m.*,
        COALESCE(r.nombre_raza, m.raza) AS raza_nombre,
        COALESCE(m.especie, r.especie) AS especie_registrada,
        p.nombres AS propietario_nombre,
        p.telefono AS propietario_telefono,
        p.correo AS propietario_correo,
        p.direccion AS propietario_direccion
      FROM mascotas m
      LEFT JOIN razas r ON m.id_raza = r.id_raza
      LEFT JOIN propietarios p ON m.id_propietario = p.id_propietario
      WHERE m.archivado_en IS NULL
    `;
    const params = [];

    if (correoFilter) {
      sql += ' AND LOWER(p.correo) = ?';
      params.push(correoFilter);
    }
    if (propIdFilter) {
      sql += ' AND m.id_propietario = ?';
      params.push(propIdFilter);
    }
    if (especieFilter && especieFilter !== 'all') {
      sql += ' AND COALESCE(m.especie, r.especie) = ?';
      params.push(mapSpeciesToDb(especieFilter));
    }

    sql += ' ORDER BY m.id_mascota DESC';

    const [mascotas] = await db.queryAsync(sql, params);
    const [vacunas] = mascotas.length
      ? await db.queryAsync(
        `SELECT *, ${VACCINE_DATES} FROM carnet_vacunacion
         WHERE id_mascota IN (?) AND archivado_en IS NULL ORDER BY fecha_aplicacion DESC, id_vacunacion DESC`,
        [mascotas.map((m) => m.id_mascota)]
      )
      : [[]];

    const vacunasByPet = new Map();
    const today = clinicToday();
    for (const vaccine of vacunas) {
      if (!vacunasByPet.has(vaccine.id_mascota)) vacunasByPet.set(vaccine.id_mascota, []);
      vacunasByPet.get(vaccine.id_mascota).push({
        ...formatVaccine(vaccine, today),
        id_vacunacion: vaccine.id_vacunacion,
        lote: vaccine.lote_fabricante,
      });
    }

    const enriched = mascotas.map((m) => ({
      ...m,
      id: m.codigo_qr || `hp-${m.id_mascota}`,
      codigoQR: m.codigo_qr,
      raza: m.raza_nombre,
      especie: m.especie_registrada,
      peso: m.peso_actual ? `${m.peso_actual} kg` : 'N/A',
      foto: m.foto_url,
      propietario: m.propietario_nombre,
      telefono: m.propietario_telefono,
      correo: m.propietario_correo,
      direccion: m.propietario_direccion,
      estadoExtravio: Boolean(m.modo_extraviado),
      chip: m.microchip,
      vacunas: vacunasByPet.get(m.id_mascota) || [],
    }));

    res.json(enriched);
  } catch (err) {
    console.error('Error al consultar mascotas:', err);
    res.status(500).json({ error: 'Error en el servidor', detalles: err.message });
  }
});

// El reporte aparece en el panel aunque aún no exista un escaneo con GPS.
router.get('/reportes/extravios', requireSession, allowRoles(STAFF_ROLES), async (req, res) => {
  try {
    const [rows] = await db.queryAsync(
      `SELECT m.id_mascota, m.codigo_qr AS codigoQR, m.nombre,
              COALESCE(m.especie, r.especie) AS especie, COALESCE(r.nombre_raza, m.raza) AS raza,
              p.nombres AS propietario
       FROM mascotas m
       LEFT JOIN razas r ON r.id_raza = m.id_raza
       INNER JOIN propietarios p ON p.id_propietario = m.id_propietario
       WHERE m.modo_extraviado = 1 AND m.archivado_en IS NULL
       ORDER BY m.id_mascota DESC`
    );
    res.json(rows);
  } catch (err) {
    console.error('[Mascotas extraviadas GET]', err.code || err.name);
    res.status(500).json({ error: 'No se pudieron cargar los reportes de extravío.' });
  }
});

/**
 * 2. GET /api/mascotas/alertas-gps
 * Lista las alertas de rescate GPS almacenadas en MySQL.
 */
router.get('/alertas-gps', petAccess, async (req, res) => {
  try {
    const ownerId = ownerScope(req.user);
    const [rows] = await db.queryAsync(
      `SELECT a.*, m.nombre AS nombreMascota, COALESCE(m.especie, r.especie) AS especie,
              COALESCE(r.nombre_raza, m.raza) AS raza, p.nombres AS propietario, p.telefono
       FROM alertas_rescate_gps a
       INNER JOIN mascotas m ON a.id_mascota = m.id_mascota
       LEFT JOIN razas r ON r.id_raza = m.id_raza
       INNER JOIN propietarios p ON m.id_propietario = p.id_propietario
       WHERE a.estado = 'activa' AND m.archivado_en IS NULL${ownerId ? ' AND m.id_propietario = ?' : ''}
       ORDER BY a.id_alerta DESC`,
      ownerId ? [ownerId] : []
    );

    const formatted = rows.map((r) => ({
      id: r.id_alerta,
      id_alerta: r.id_alerta,
      id_mascota: r.id_mascota,
      codigoMascota: r.codigo_qr,
      nombreMascota: r.nombreMascota,
      especie: r.especie,
      raza: r.raza,
      propietario: r.propietario,
      telefono: r.telefono,
      lat: Number(r.latitud),
      lng: Number(r.longitud),
      precision: `${r.precision_metros || 15} metros`,
      mapsUrl: r.maps_url,
      mensaje_rescatista: r.mensaje_rescatista,
      fechaCompleta: new Date(r.creado_en).toLocaleString('es-PE', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
      estado: r.estado,
    }));

    res.json(formatted);
  } catch (err) {
    console.error('Error obteniendo alertas GPS:', err);
    res.status(500).json({ error: 'Error al obtener alertas GPS' });
  }
});

/**
 * 3. PATCH /api/mascotas/alertas-gps/:id/resolver
 */
router.patch('/alertas-gps/:id/resolver', petAccess, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'ID de alerta inválido' });
    const ownerId = ownerScope(req.user);
    const [result] = await db.queryAsync(
      `UPDATE alertas_rescate_gps a JOIN mascotas m ON a.id_mascota = m.id_mascota
       SET a.estado = 'resuelta' WHERE a.id_alerta = ?${ownerId ? ' AND m.id_propietario = ?' : ''}`,
      ownerId ? [id, ownerId] : [id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Alerta no encontrada.' });
    res.json({ success: true, id_alerta: id, estado: 'resuelta' });
  } catch (err) {
    console.error('Error resolviendo alerta GPS:', err);
    res.status(500).json({ error: 'Error al resolver alerta GPS' });
  }
});

/**
 * 4. GET /api/mascotas/:codigo
 * Ficha pública QR respetando Ley N° 29733 (privacidad del dueño en modo habitual vs modo mascota perdida).
 */
router.get('/:codigo', async (req, res) => {
  try {
    const codigo = sanitizeText(req.params.codigo, 50).toUpperCase();
    const [rows] = await db.queryAsync(
      `SELECT m.*,
        COALESCE(r.nombre_raza, m.raza) AS raza_nombre,
        COALESCE(m.especie, r.especie) AS especie_registrada,
        p.nombres AS propietario_nombre,
        p.telefono AS propietario_telefono,
        p.direccion AS propietario_direccion
       FROM mascotas m
       LEFT JOIN razas r ON m.id_raza = r.id_raza
       LEFT JOIN propietarios p ON m.id_propietario = p.id_propietario
       WHERE m.codigo_qr = ? AND m.archivado_en IS NULL
       LIMIT 1`,
      [codigo]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Mascota no encontrada' });
    }

    const m = rows[0];
    const [vacunas] = await db.queryAsync(
      `SELECT *, ${VACCINE_DATES} FROM carnet_vacunacion WHERE id_mascota = ? AND archivado_en IS NULL ORDER BY fecha_aplicacion DESC`,
      [m.id_mascota]
    );

    const isLost = Boolean(m.modo_extraviado);
    const today = clinicToday();

    res.set('Cache-Control', 'no-store').json({
      codigo: m.codigo_qr,
      codigoQR: m.codigo_qr,
      nombre: m.nombre,
      especie: m.especie_registrada,
      raza: m.raza_nombre,
      edad: m.edad || 'Sin registrar',
      sexo: m.sexo,
      peso: m.peso_actual ? `${m.peso_actual} kg` : 'N/A',
      color: m.color || 'No especificado',
      foto: m.foto_url,
      alergias: m.alergias || 'Sin alergias médicas reportadas.',
      estadoExtravio: isLost,
      recompensa: isLost ? m.recompensa : null,
      // Privacidad Ley N° 29733: solo exponer teléfono de contacto directo si está en Modo Mascota Perdida
      propietario: isLost ? m.propietario_nombre : null,
      telefono: isLost ? m.propietario_telefono : null,
      distrito: null,
      clinica: process.env.CLINIC_NAME || 'Clínica Veterinaria Huellas',
      dirClinica: process.env.CLINIC_ADDRESS?.trim() || null,
      telClinica: process.env.CLINIC_PHONE?.trim() || null,
      vacunas: vacunas.map((vaccine) => {
        const { nombre, fecha, proxima, estado, vet } = formatVaccine(vaccine, today);
        return { nombre, fecha, proxima, estado, vet };
      }),
    });
  } catch (err) {
    console.error('Error consultando ficha QR:', err);
    res.status(500).json({ error: 'Error al obtener ficha QR' });
  }
});

/**
 * Registra el paciente y su peso inicial, con un recordatorio preventivo opcional.
 * Las vacunas aplicadas se registran por separado en el módulo clínico.
 */
router.post('/', requireSession, allowRoles([...RECEPTION_ROLES, ...OWNER_ROLES]), async (req, res) => {
  try {
    const body = req.body || {};
    const nombre = sanitizeText(body.nombre, 80);
    const pesoInput = body.peso_actual ?? body.peso;
    const peso = parseWeightKg(pesoInput);
    if (!nombre || (pesoInput != null && pesoInput !== '' && peso === null)) {
      return res.status(400).json({ error: 'Ingresa un nombre y, si indicas el peso, usa un valor válido en kg.' });
    }

    const ownerId = ownerScope(req.user) || Number(body.id_propietario);
    if (!Number.isSafeInteger(ownerId) || ownerId < 1) {
      return res.status(400).json({ error: 'Selecciona un propietario registrado.' });
    }

    const especie = mapSpeciesToDb(body.especie);
    const raza = sanitizeText(body.raza || body.raza_nombre, 80);
    const sexo = body.sexo === 'Hembra' ? 'Hembra' : 'Macho';
    const foto = body.foto_url || body.foto || null;
    if (foto && (typeof foto !== 'string' || !/^(https?:\/\/|data:image\/(jpeg|png|webp|gif);base64,)/i.test(foto))) {
      return res.status(400).json({ error: 'Usa una imagen JPG, PNG, WebP o GIF.' });
    }
    const placaSolicitada = ownerScope(req.user) ? '' : sanitizeText(body.codigo_qr || body.codigoQR, 50);
    if (placaSolicitada && !/^[a-z0-9-]+$/i.test(placaSolicitada)) {
      return res.status(400).json({ error: 'El código de placa solo admite letras, números y guiones.' });
    }
    const codigoQR = (placaSolicitada || `HP-${randomBytes(12).toString('hex')}`).toUpperCase();
    const microchip = sanitizeText(body.microchip || body.chip, 50) || null;
    const recordatorio = sanitizeText(body.recordatorio_preventivo, 120);
    const dias = Number(body.reminderDays);
    if (recordatorio && ![15, 30, 60, 90].includes(dias)) {
      return res.status(400).json({ error: 'Selecciona un plazo válido para el recordatorio.' });
    }

    const created = await db.withTransaction(async (conn) => {
      const [[owner]] = await conn.query(
        'SELECT id_propietario, nombres, telefono, correo FROM propietarios WHERE id_propietario = ? FOR SHARE',
        [ownerId]
      );
      if (!owner) return null;

      const catalogName = raza.toLowerCase() === 'otro' ? OTHER_BREEDS[especie] || raza : raza;
      const [[razaRow]] = await conn.query(
        'SELECT id_raza, nombre_raza FROM razas WHERE nombre_raza = ? AND especie = ? LIMIT 1',
        [catalogName || null, especie]
      );
      const [pet] = await conn.query(
        `INSERT INTO mascotas
         (id_propietario, id_raza, codigo_qr, microchip, nombre, especie, raza, sexo, edad, fecha_nacimiento, peso_actual, color, foto_url, alergias, recompensa, creado_en)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, CURRENT_TIMESTAMP)`,
        [
          ownerId, razaRow?.id_raza ?? null, codigoQR, microchip, nombre, especie, razaRow?.nombre_raza || raza || null, sexo,
          sanitizeText(body.edad, 50) || null, body.fecha_nacimiento || null, peso,
          sanitizeText(body.color, 80) || null, foto, sanitizeText(body.alergias, 500) || null,
        ]
      );
      if (peso !== null) {
        await conn.query(
          "INSERT INTO registro_pesos (id_mascota, peso_kg, origen) VALUES (?, ?, 'registro')",
          [pet.insertId, peso]
        );
      }

      let idRecordatorio = null;
      if (recordatorio && owner.telefono) {
        const asunto = sanitizeText(`Recordatorio preventivo para ${nombre}`, 150);
        const mensaje = `Hola ${owner.nombres}. Te recordamos consultar con tu clínica sobre ${recordatorio} para ${nombre}.`;
        const [reminder] = await conn.query(
          `INSERT INTO recordatorios
           (id_mascota, id_propietario, canal, asunto, mensaje, telefono_destino, correo_destino, fecha_programada, estado)
           VALUES (?, ?, 'WhatsApp', ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), 'Programado')`,
          [pet.insertId, ownerId, asunto, mensaje, owner.telefono, owner.correo, dias]
        );
        idRecordatorio = reminder.insertId;
      }

      return {
        id_mascota: pet.insertId,
        id_propietario: ownerId,
        codigo_qr: codigoQR,
        microchip,
        id_recordatorio: idRecordatorio,
      };
    });

    if (!created) return res.status(404).json({ error: 'No se encontró el perfil del propietario. Regístralo antes de asignarle una mascota.' });
    return res.status(201).json({ success: true, ...created });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una mascota con esa placa o microchip.' });
    const code = err.code || err.name;
    const field = code === 'ER_NO_DEFAULT_FOR_FIELD' && err.sqlMessage?.match(/'([a-zA-Z0-9_]+)'/)?.[1];
    if (field) {
      const table = err.sql?.match(/^\s*INSERT INTO (mascotas|registro_pesos|recordatorios)\b/i)?.[1];
      console.error('Error al registrar la mascota:', code, 'Campo obligatorio sin valor', table ? `${table}.${field}` : field);
    } else {
      console.error('Error al registrar la mascota:', code);
    }
    return res.status(500).json({ error: 'Error al guardar la mascota en la base de datos.' });
  }
});

/**
 * 6. PATCH /api/mascotas/:id/extravio
 * Activa o desactiva el Modo Mascota Perdida en MySQL y notifica por WhatsApp al dueño.
 */
router.patch('/:id/extravio', petAccess, async (req, res) => {
  try {
    const idParam = sanitizeText(req.params.id, 50);
    const ownerId = ownerScope(req.user);
    const nuevoEstado = req.body?.estadoExtravio;
    if (typeof nuevoEstado !== 'boolean') {
      return res.status(400).json({ error: 'Indica si deseas activar o desactivar el modo extravío.' });
    }
    const result = await db.withTransaction(async (conn) => {
      const [[pet]] = await conn.query(
        `SELECT m.*, p.nombres AS propietario_nombre, p.telefono AS propietario_telefono, p.correo AS propietario_correo
         FROM mascotas m
         INNER JOIN propietarios p ON m.id_propietario = p.id_propietario
         WHERE (m.codigo_qr = ? OR CAST(m.id_mascota AS CHAR) = ?) AND m.archivado_en IS NULL
         ${ownerId ? 'AND m.id_propietario = ?' : ''} LIMIT 1 FOR UPDATE`,
        ownerId ? [idParam, idParam, ownerId] : [idParam, idParam]
      );
      if (!pet) return null;
      const changed = Boolean(pet.modo_extraviado) !== nuevoEstado;
      if (changed) {
        await conn.query('UPDATE mascotas SET modo_extraviado = ? WHERE id_mascota = ?', [Number(nuevoEstado), pet.id_mascota]);
      }
      if (!nuevoEstado) {
        await conn.query("UPDATE alertas_rescate_gps SET estado = 'resuelta' WHERE id_mascota = ? AND estado = 'activa'", [pet.id_mascota]);
      }
      return { pet, changed };
    });
    if (!result) return res.status(404).json({ error: 'Mascota no encontrada' });

    const { pet, changed } = result;
    if (changed && nuevoEstado && pet.codigo_qr && pet.propietario_telefono) {
      sendLostPetAlert({
        id_mascota: pet.id_mascota,
        id_propietario: pet.id_propietario,
        petName: pet.nombre,
        codigoQR: pet.codigo_qr,
        ownerName: pet.propietario_nombre,
        ownerPhone: pet.propietario_telefono,
        ownerEmail: pet.propietario_correo,
      }).catch((e) => console.warn('[Extravío Alert]', e.message));
    }

    res.json({
      success: true,
      id_mascota: pet.id_mascota,
      codigo_qr: pet.codigo_qr,
      estadoExtravio: nuevoEstado,
    });
  } catch (err) {
    console.error('Error actualizando modo extravío:', err);
    res.status(500).json({ error: 'Error al actualizar estado de extravío' });
  }
});

/**
 * 7. POST /api/mascotas/:codigo/alerta-gps
 * Guarda coordenadas GPS de rescate en MySQL y envía alerta automática al número del propietario.
 */
router.post('/:codigo/alerta-gps', async (req, res) => {
  try {
    const codigo = sanitizeText(req.params.codigo, 50).toUpperCase();
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    const precision = Number(req.body?.precision_metros) || 15;
    const mensajeRescatista = sanitizeText(req.body?.mensaje || '', 400);

    if (req.body?.lat == null || req.body?.lng == null ||
        !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'Coordenadas GPS inválidas.' });
    }

    const mapsUrl = `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
    const saved = await db.withTransaction(async (conn) => {
      const [[pet]] = await conn.query(
        `SELECT m.*, p.nombres AS propietario_nombre, p.telefono AS propietario_telefono, p.correo AS propietario_correo
         FROM mascotas m
         INNER JOIN propietarios p ON m.id_propietario = p.id_propietario
         WHERE m.codigo_qr = ? AND m.modo_extraviado = 1 AND m.archivado_en IS NULL LIMIT 1 FOR SHARE`,
        [codigo]
      );
      if (!pet) return null;
      const [ins] = await conn.query(
        `INSERT INTO alertas_rescate_gps (id_mascota, codigo_qr, latitud, longitud, precision_metros, maps_url, mensaje_rescatista, estado)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'activa')`,
        [pet.id_mascota, pet.codigo_qr, lat, lng, precision, mapsUrl, mensajeRescatista || null]
      );
      return { pet, id: ins.insertId };
    });
    if (!saved) return res.status(404).json({ error: 'Esta placa no tiene una alerta de extravío activa.' });

    const { pet, id } = saved;

    let notificacion = null;
    if (pet.propietario_telefono) {
      try {
        notificacion = await sendLostPetAlert({
          id_mascota: pet.id_mascota,
          id_propietario: pet.id_propietario,
          petName: pet.nombre,
          codigoQR: pet.codigo_qr,
          ownerName: pet.propietario_nombre,
          ownerPhone: pet.propietario_telefono,
          ownerEmail: pet.propietario_correo,
          mapsUrl,
        });
      } catch (msgErr) {
        console.warn('[GPS Alert] Error enviando notificación automática:', msgErr.message);
      }
    }

    res.status(201).json({
      success: true,
      id_alerta: id,
      mapsUrl,
      notificacion_enviada: Boolean(notificacion?.success),
    });
  } catch (err) {
    console.error('Error guardando alerta GPS:', err);
    res.status(500).json({ error: 'Error al registrar alerta GPS' });
  }
});

module.exports = router;
