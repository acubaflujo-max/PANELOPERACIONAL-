// Avisos de WhatsApp para remesas MANDA YA: formulario al grupo operacional y
// comprobante al remitente. Reutiliza Evolution API (src/whatsapp.js).
// El grupo operacional recibe el PAN completo cuando el servidor lo descifra.
// El comprobante al cliente, las respuestas JSON del panel y los logs siguen
// sin el PAN completo ni tarjeta_cifrada.

const fs = require('fs');
const path = require('path');
const wa = require('./whatsapp');

const CONF_NOMBRE = 'mandaya-whatsapp.json';
const ENV_GRUPO = 'MANDAYA_WHATSAPP_GRUPO_OPERACIONAL';

function datosLocales() {
  return process.env.FLUJOBOT_DATA || path.join(process.env.LOCALAPPDATA || __dirname, 'FlujoBot');
}

function confPath() {
  return path.join(datosLocales(), CONF_NOMBRE);
}

function grupoDesdeEntorno() {
  if (!Object.prototype.hasOwnProperty.call(process.env, ENV_GRUPO)) return null;
  return String(process.env[ENV_GRUPO] || '').trim();
}

function leerGrupoGuardado() {
  try {
    const c = JSON.parse(fs.readFileSync(confPath(), 'utf8'));
    return String(c.grupoOperacional || '').trim();
  } catch {
    return '';
  }
}

function grupoValido(id) {
  return /^\d{8,20}@g\.us$/.test(String(id || '').trim());
}

function leerGrupoOperacional() {
  const entorno = grupoDesdeEntorno();
  if (entorno !== null) return entorno;
  return leerGrupoGuardado();
}

function estadoGrupo() {
  const entorno = grupoDesdeEntorno();
  const grupoOperacional = leerGrupoOperacional();
  return {
    grupoOperacional,
    desdeEntorno: entorno !== null,
    configurado: !!grupoOperacional,
  };
}

function guardarGrupoOperacional(id) {
  if (grupoDesdeEntorno() !== null) {
    throw new Error('El grupo operacional se define con MANDAYA_WHATSAPP_GRUPO_OPERACIONAL en el servidor');
  }
  const grupoOperacional = String(id || '').trim();
  if (grupoOperacional && !grupoValido(grupoOperacional)) {
    throw new Error('El grupo operacional debe ser un identificador de WhatsApp (ej. 1203630…@g.us)');
  }
  fs.mkdirSync(datosLocales(), { recursive: true });
  fs.writeFileSync(confPath(), JSON.stringify({ grupoOperacional }, null, 2));
  return estadoGrupo();
}

function soloDigitos(v) {
  return String(v || '').replace(/\D/g, '');
}

function normalizarTelefono(v) {
  const n = soloDigitos(v);
  if (!/^[1-9]\d{7,14}$/.test(n)) return '';
  return n;
}

function ult4Seguro(v) {
  const d = soloDigitos(v);
  return d ? d.slice(-4) : '';
}

function numEs(v, decimales) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '–';
  return n.toFixed(decimales).replace('.', ',');
}

function fechaLegible(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  return d.toLocaleString('es-BR', { timeZone: 'America/Sao_Paulo' });
}

function textoSeguro(v) {
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function formatearPanCompleto(pan) {
  const d = soloDigitos(pan);
  if (d.length !== 16) return '';
  return d.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function formatearFormularioOperacional(solicitud, { tarjetaCompleta } = {}) {
  const s = solicitud || {};
  const ult4 = ult4Seguro(s.beneficiarioUlt4);
  const pan = formatearPanCompleto(tarjetaCompleta);
  const lineas = [
    '📋 NUEVA REMESA MANDA YA',
    '',
    `Código: ${textoSeguro(s.codigo) || '–'}`,
    `Monto enviado: R$ ${numEs(s.montoBrl, 2)}`,
    `Tasa: 1 BRL = ${numEs(s.tasaCup, 1)} CUP`,
    `Monto a entregar: ${numEs(s.montoCup, 0)} CUP`,
    '',
    `Beneficiario: ${textoSeguro(s.beneficiarioNombre) || '–'}`,
    `Teléfono: ${textoSeguro(s.beneficiarioTelefono) || '–'}`,
    pan ? `Tarjeta: ${pan}` : `Tarjeta: •••• ${ult4 || '––––'}`,
  ];
  const remitente = textoSeguro(s.remitenteTelefono);
  if (remitente) lineas.push(`WhatsApp del remitente: ${remitente}`);
  lineas.push(`Fecha/hora: ${fechaLegible(s.actualizadoEn || s.creadoEn)}`);
  return lineas.join('\n');
}

function formatearComprobanteCliente(solicitud, tipo) {
  const s = solicitud || {};
  const ult4 = ult4Seguro(s.beneficiarioUlt4);
  const encabezado = tipo === 'entregada'
    ? '¡Tu remesa fue entregada en la tarjeta!'
    : '¡Tu pago PIX fue confirmado y tu remesa está en camino!';
  return [
    encabezado,
    '',
    `Código: ${textoSeguro(s.codigo) || '–'}`,
    `Monto enviado: R$ ${numEs(s.montoBrl, 2)}`,
    `Monto a entregar: ${numEs(s.montoCup, 0)} CUP`,
    `Beneficiario: ${textoSeguro(s.beneficiarioNombre) || '–'}`,
    ult4 ? `Tarjeta: •••• ${ult4}` : null,
    '',
    'Gracias por usar MANDA YA.',
  ].filter((l) => l !== null).join('\n');
}

function resultadoVacio() {
  return { enviado: false, error: null };
}

async function intentarEnviar(enviar, destino, texto) {
  try {
    await enviar(destino, texto);
    return { enviado: true, error: null };
  } catch (e) {
    return { enviado: false, error: e.message || String(e) };
  }
}

async function enviarFormularioGrupo(solicitud, { enviar = wa.enviar, grupoId = leerGrupoOperacional(), tarjetaCompleta, avisoTarjeta } = {}) {
  if (!grupoId) return { enviado: false, error: 'No hay grupo operacional de WhatsApp configurado', aviso: avisoTarjeta || null };
  const resultado = await intentarEnviar(enviar, grupoId, formatearFormularioOperacional(solicitud, { tarjetaCompleta }));
  if (avisoTarjeta) resultado.aviso = avisoTarjeta;
  return resultado;
}

async function enviarComprobanteCliente(solicitud, tipo, { enviar = wa.enviar } = {}) {
  const tel = normalizarTelefono(solicitud?.remitenteTelefono);
  if (!tel) return { enviado: false, error: solicitud?.remitenteTelefono ? 'WhatsApp del remitente no válido' : null };
  return intentarEnviar(enviar, tel, formatearComprobanteCliente(solicitud, tipo));
}

async function notificarCambioEstado(solicitud, nuevoEstado, opciones = {}) {
  const notificaciones = { grupoOperacional: resultadoVacio(), cliente: resultadoVacio() };
  try {
    if (nuevoEstado === 'en_proceso_transferencia') {
      notificaciones.grupoOperacional = await enviarFormularioGrupo(solicitud, opciones);
      if (solicitud?.remitenteTelefono) {
        notificaciones.cliente = await enviarComprobanteCliente(solicitud, 'en_proceso_transferencia', opciones);
      }
    } else if (nuevoEstado === 'entregada' && solicitud?.remitenteTelefono) {
      notificaciones.cliente = await enviarComprobanteCliente(solicitud, 'entregada', opciones);
    }
  } catch (e) {
    if (!notificaciones.grupoOperacional.error) notificaciones.grupoOperacional.error = e.message || String(e);
  }
  return notificaciones;
}

module.exports = {
  ENV_GRUPO, CONF_NOMBRE,
  leerGrupoOperacional, guardarGrupoOperacional, estadoGrupo, grupoValido,
  normalizarTelefono, formatearPanCompleto, formatearFormularioOperacional, formatearComprobanteCliente,
  enviarFormularioGrupo, enviarComprobanteCliente, notificarCambioEstado,
};
