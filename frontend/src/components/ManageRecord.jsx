import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../services/apiClient';
import '../styles/manageRecord.css';

const accountStates = [['activo', 'Activa'], ['inactivo', 'Inactiva']];
const consultationStates = [['waiting', 'En espera'], ['progress', 'En curso'], ['done', 'Atendida']];
const FORMS = {
  usuarios: {
    label: 'cuenta',
    removal: 'Archivar cuenta',
    notice: 'Se cerrarán sus sesiones y la cuenta dejará de aparecer en el panel.',
    fields: [['nombres', 'Nombre completo', 'text', 120], ['estado', 'Estado de la cuenta', accountStates],
      ['especialidad', 'Especialidad o área', 'text', 100, true], ['turno', 'Turno', 'text', 60, true]],
  },
  mascotas: {
    label: 'mascota',
    removal: 'Retirar mascota',
    notice: 'Su placa dejará de mostrar la ficha y se cancelarán los recordatorios pendientes. La clínica conservará su historial.',
    fields: [['nombre', 'Nombre de la mascota', 'text', 80],
      ['sexo', 'Sexo', [['Macho', 'Macho'], ['Hembra', 'Hembra']], null, true],
      ['edad', 'Edad aproximada', 'text', 50, true], ['color', 'Color', 'text', 80, true],
      ['alergias', 'Alergias o cuidados especiales', 'textarea', 500, true]],
  },
  propietarios: {
    label: 'perfil del propietario',
    removal: 'Eliminar perfil',
    notice: 'Esta acción elimina un perfil sin cuenta vinculada ni historial clínico.',
    fields: [['nombres', 'Nombre completo', 'text', 120], ['telefono', 'Celular', 'tel', 30],
      ['direccion', 'Dirección', 'text', 255]],
  },
  consultas: {
    label: 'consulta',
    removal: 'Anular consulta',
    notice: 'La consulta se retirará del listado y de los indicadores clínicos.',
    fields: [['reason', 'Motivo', 'text', 255], ['diagnostico', 'Diagnóstico', 'textarea', 2000],
      ['tratamiento_receta', 'Tratamiento', 'textarea', 2000, true], ['status', 'Estado', consultationStates]],
  },
  vacunas: {
    label: 'vacuna',
    removal: 'Anular vacuna',
    notice: 'Usa esta acción para corregir un registro ingresado por error. La dosis volverá al inventario del lote si está vinculada.',
    fields: [['fecha_aplicacion', 'Fecha de aplicación', 'date'], ['fecha_proximo_refuerzo', 'Fecha de refuerzo', 'date'],
      ['observaciones', 'Observaciones', 'textarea', 255, true]],
  },
  'lotes-vacunas': {
    label: 'lote',
    removal: 'Eliminar lote',
    notice: 'Se eliminará el lote del inventario si todavía está libre de registros de vacunación.',
    fields: [['vacuna', 'Vacuna', 'text', 120], ['lote_fabricante', 'Código del lote', 'text', 60],
      ['fecha_vencimiento', 'Vencimiento', 'date'], ['dosis_iniciales', 'Dosis recibidas', 'number']],
  },
  recordatorios: {
    label: 'recordatorio',
    removal: 'Retirar recordatorio',
    notice: 'El recordatorio dejará de enviarse. Los envíos que ya se hicieron quedan disponibles en el historial.',
    fields: [['asunto', 'Asunto', 'text', 150], ['mensaje', 'Mensaje', 'textarea', 2000],
      ['fecha_programada', 'Fecha y hora programadas', 'datetime-local']],
  },
};

export default function ManageRecord({ resource, item, id, userId, onClose, onSaved }) {
  const form = FORMS[resource];
  const ownAccount = resource === 'usuarios' && userId === id;
  const sent = resource === 'recordatorios' && item.estado === 'Enviado';
  const fields = form.fields.filter(([key]) => resource !== 'usuarios' || !['Propietario', 'Cliente'].includes(item.rol)
    || !['especialidad', 'turno'].includes(key));
  const dialog = useRef(null);
  const [inputs, setInputs] = useState(() => Object.fromEntries(form.fields.map(([key]) => [
    key, (key === 'fecha_programada' ? item.fecha_local : item[key]) ?? '',
  ])));
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  const submit = async (method, recovery = false) => {
    if (pending) return;
    setPending(true);
    setError('');
    setFeedback('');
    try {
      const path = `/gestion/${resource}/${id}`;
      if (recovery) {
        const { message } = await apiFetch(`${path}/recuperacion`, { method: 'POST' });
        setFeedback(message);
      } else {
        await apiFetch(path, {
          method,
          ...(method === 'PATCH' && { body: JSON.stringify(inputs) }),
        });
        onSaved(method === 'DELETE' ? 'Se retiró el registro.' : 'Se guardaron los cambios.');
      }
    } catch (failure) {
      setError(failure.message);
    } finally {
      setPending(false);
    }
  };

  return (
    <dialog ref={dialog} className="hp-manage-dialog" aria-labelledby="hp-manage-title"
      onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}>
      <header className="hp-manage-header">
        <div>
          <h2 id="hp-manage-title">{confirmRemoval ? form.removal : `Gestionar ${form.label}`}</h2>
          <p>{item.nombres || item.nombre || item.pet || item.vacuna || item.asunto}</p>
        </div>
        <button className="hp-manage-dismiss" type="button" aria-label="Cerrar" disabled={pending} onClick={onClose}>×</button>
      </header>
      {error && <p role="alert" className="hp-manage-error">{error}</p>}
      {feedback && <p role="status" className="hp-manage-feedback">{feedback}</p>}
      {confirmRemoval ? (
        <>
          <p>{form.notice}</p>
          <div className="hp-manage-actions">
            <button type="button" disabled={pending} onClick={() => { setConfirmRemoval(false); setError(''); }}>Volver</button>
            <button type="button" className="hp-manage-danger" disabled={pending} onClick={() => submit('DELETE')}>
              {pending ? 'Guardando…' : form.removal}
            </button>
          </div>
        </>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); submit('PATCH'); }}>
          {sent ? <p>Este mensaje ya fue enviado y figura en el historial.</p> : (
            <fieldset disabled={pending}>
              {fields.map(([key, label, type, length, optional]) => {
                const attrs = {
                  value: inputs[key], required: !optional,
                  onChange: (event) => setInputs({ ...inputs, [key]: event.target.value }),
                };
                return (
                  <label key={key}>
                    <span>{label}</span>
                    {Array.isArray(type) ? <select {...attrs}>
                      <option value="">Selecciona una opción</option>
                      {type.map(([value, title]) => <option key={value} value={value}
                        disabled={ownAccount && key === 'estado' && value === 'inactivo'}>{title}</option>)}
                    </select> : type === 'textarea' ? <textarea {...attrs} maxLength={length} rows={3} />
                      : <input {...attrs} type={type} maxLength={length} min={type === 'number' ? 1 : undefined} />}
                  </label>
                );
              })}
            </fieldset>
          )}
          <div className="hp-manage-actions">
            {!ownAccount && <button type="button" className="hp-manage-danger" disabled={pending}
              onClick={() => { setConfirmRemoval(true); setError(''); setFeedback(''); }}>{form.removal}</button>}
            {resource === 'usuarios' && item.estado === 'activo' && (
              <button type="button" disabled={pending} onClick={() => submit('POST', true)}>Enviar código de recuperación</button>
            )}
            {!sent && <button className="hp-manage-save" type="submit" disabled={pending}>
              {pending ? 'Guardando…' : 'Guardar cambios'}
            </button>}
          </div>
        </form>
      )}
    </dialog>
  );
}
