// Puente con el esquema mandaya de Supabase (app cliente MANDA YA).
// Usa la misma URL del proyecto que el ERP, pero TODAS las peticiones PostgREST
// llevan Accept-Profile y Content-Profile: mandaya. Nunca lee ni escribe las
// tablas public del ERP (lotes, envios, gastos, tasas, ajustes).
// Si faltan SUPABASE_URL y la clave de servicio, la sincronización queda apagada
// y el panel sigue funcionando.

const { descifrarPanTarjeta } = require('./mandayaKms');

const ESTADOS = ['nueva', 'pix_recibido', 'en_proceso_transferencia', 'entregada', 'cancelada'];
const TRANSICIONES = {
  nueva: ['pix_recibido', 'cancelada'],
  pix_recibido: ['en_proceso_transferencia'],
  en_proceso_transferencia: ['entregada'],
};
const CAMPOS_SOLICITUD = [
  'codigo', 'monto_brl', 'tasa_cup', 'monto_cup', 'estado', 'motivo_cancelacion',
  'revision_pendiente', 'vence_en', 'beneficiario_nombre', 'beneficiario_direccion',
  'beneficiario_telefono', 'beneficiario_ult4', 'pix', 'mensaje_socio', 'creado_en', 'actualizado_en',
];
const SELECT_SOLICITUD = CAMPOS_SOLICITUD.join(',');
const SELECT_SOLICITUD_CON_REMITENTE = `${SELECT_SOLICITUD},remitente_telefono`;
const SELECT_OPERACION = `${SELECT_SOLICITUD_CON_REMITENTE},tarjeta_cifrada,clave_version`;
const SENSIBLES = new Set(['tarjeta_cifrada', 'token_cliente_hash', 'clave_version']);

function leerConf() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return { url, key };
}

const configurado = () => {
  const c = leerConf();
  return !!(c.url && c.key);
};

function exigirConfig() {
  if (!configurado()) throw new Error('MANDA YA no está configurado en este servidor');
}

function cabeceras(conf, extra = {}) {
  const headers = {
    apikey: conf.key,
    'Content-Type': 'application/json',
    'Accept-Profile': 'mandaya',
    'Content-Profile': 'mandaya',
    ...extra,
  };
  // Las claves antiguas (JWT, incluida service_role) también van en Authorization.
  if (conf.key.startsWith('eyJ')) headers.Authorization = `Bearer ${conf.key}`;
  return headers;
}

async function llamar(metodo, ruta, { cuerpo, prefer } = {}) {
  exigirConfig();
  const conf = leerConf();
  const headers = cabeceras(conf, prefer ? { Prefer: prefer } : {});
  const r = await fetch(`${conf.url}/rest/v1/${ruta}`, {
    method: metodo,
    headers,
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    signal: AbortSignal.timeout(15000),
  });
  const texto = await r.text();
  let json = null;
  try { json = texto ? JSON.parse(texto) : null; } catch { json = { message: texto }; }
  if (!r.ok) {
    let msg = json?.message || json?.msg || `HTTP ${r.status}`;
    if (json?.code === '42501' || /permission denied/i.test(msg)) msg = 'esa clave no tiene acceso al esquema mandaya';
    else if (r.status === 401) msg = 'clave inválida';
    else if (json?.code === 'PGRST106' || /schema must be one of/i.test(msg)) msg = 'el esquema mandaya no está expuesto en la API de Supabase';
    else if (json?.code === 'PGRST205') msg = 'faltan las tablas de MANDA YA en el esquema mandaya';
    const e = new Error(`MANDA YA: ${msg}`);
    e.status = r.status;
    throw e;
  }
  return json;
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const txt = (v) => (v === null || v === undefined ? '' : String(v));

function deTasa(fila) {
  if (!fila) return null;
  return {
    tasaCup: num(fila.tasa_cup),
    tasaPequena: num(fila.tasa_pequena),
    usdBrl: num(fila.usd_brl),
    cupUsd: num(fila.cup_usd),
    umbralBrl: num(fila.umbral_brl),
    montoMinimoBrl: num(fila.monto_minimo_brl),
    origen: txt(fila.origen) || 'panel_operacional',
    publicadaPor: txt(fila.publicada_por),
    publicadaEn: txt(fila.publicada_en),
  };
}

function extraerRemitenteTelefono(fila) {
  const directo = txt(fila?.remitente_telefono).trim();
  if (directo) return directo;
  const mensaje = txt(fila?.mensaje_socio);
  const m = /whatsapp_remitente:\s*([+\d][\d\s().-]{6,24})/i.exec(mensaje);
  return m ? m[1].trim() : '';
}

function deSolicitud(fila) {
  const item = {
    codigo: txt(fila.codigo),
    montoBrl: num(fila.monto_brl),
    tasaCup: num(fila.tasa_cup),
    montoCup: num(fila.monto_cup),
    estado: txt(fila.estado) || 'nueva',
    motivoCancelacion: txt(fila.motivo_cancelacion),
    revisionPendiente: !!fila.revision_pendiente,
    venceEn: txt(fila.vence_en),
    beneficiarioNombre: txt(fila.beneficiario_nombre),
    beneficiarioDireccion: txt(fila.beneficiario_direccion),
    beneficiarioTelefono: txt(fila.beneficiario_telefono),
    beneficiarioUlt4: txt(fila.beneficiario_ult4),
    pix: txt(fila.pix),
    mensajeSocio: txt(fila.mensaje_socio),
    remitenteTelefono: extraerRemitenteTelefono(fila),
    creadoEn: txt(fila.creado_en),
    actualizadoEn: txt(fila.actualizado_en),
  };
  for (const k of SENSIBLES) delete item[k];
  return item;
}

function columnaRemitenteAusente(error) {
  const m = String(error?.message || '');
  return /remitente_telefono/i.test(m) || error?.status === 400 && /column|schema cache|PGRST204/i.test(m);
}

function columnaTarjetaAusente(error) {
  const m = String(error?.message || '');
  return /tarjeta_cifrada|clave_version/i.test(m);
}

async function consultarSolicitudes(construirRuta) {
  try {
    return await llamar('GET', construirRuta(SELECT_SOLICITUD_CON_REMITENTE));
  } catch (e) {
    if (!columnaRemitenteAusente(e)) throw e;
    return llamar('GET', construirRuta(SELECT_SOLICITUD));
  }
}

function numeroPositivo(v, nombre) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`«${nombre}» debe ser un número mayor que 0`);
  return n;
}

function numeroOpcional(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function publicarTasaMandaya({ tasaCup, tasaPequena, usdBrl, cupUsd, publicadaPor, umbralBrl, montoMinimoBrl } = {}) {
  exigirConfig();
  const fila = {
    tasa_cup: numeroPositivo(tasaCup, 'tasaCup'),
    tasa_pequena: numeroPositivo(tasaPequena, 'tasaPequena'),
    usd_brl: numeroOpcional(usdBrl),
    cup_usd: numeroOpcional(cupUsd),
    origen: 'panel_operacional',
    publicada_por: publicadaPor ? String(publicadaPor).slice(0, 80) : 'panel_operacional',
    publicada_en: new Date().toISOString(),
  };
  if (umbralBrl !== undefined && umbralBrl !== null && umbralBrl !== '') fila.umbral_brl = numeroPositivo(umbralBrl, 'umbralBrl');
  if (montoMinimoBrl !== undefined && montoMinimoBrl !== null && montoMinimoBrl !== '') fila.monto_minimo_brl = numeroPositivo(montoMinimoBrl, 'montoMinimoBrl');
  const creado = await llamar('POST', 'tasas_publicadas', { cuerpo: fila, prefer: 'return=representation' });
  return deTasa(Array.isArray(creado) ? creado[0] : creado) || deTasa(fila);
}

async function leerTasaMandaya() {
  if (!configurado()) return null;
  const filas = await llamar('GET', 'tasas_publicadas?select=tasa_cup,tasa_pequena,usd_brl,cup_usd,umbral_brl,monto_minimo_brl,origen,publicada_por,publicada_en&order=publicada_en.desc&limit=1');
  return deTasa(Array.isArray(filas) ? filas[0] : null);
}

async function listarSolicitudesMandaya() {
  if (!configurado()) return [];
  const filas = await consultarSolicitudes((select) => `solicitudes_web?select=${select}&order=creado_en.desc&limit=100`);
  return (Array.isArray(filas) ? filas : []).map(deSolicitud);
}

function codigoValido(codigo) {
  const c = String(codigo || '').trim();
  if (!/^[A-Za-z0-9._-]{3,80}$/.test(c)) throw new Error('Código de solicitud no válido');
  return c;
}

function transicionPermitida(actual, nuevoEstado) {
  if (!ESTADOS.includes(nuevoEstado)) throw new Error(`Estado no válido: ${nuevoEstado}`);
  if (actual.motivoCancelacion === 'pix_vencido' && nuevoEstado !== 'cancelada') {
    throw new Error('El PIX de esta remesa venció: no se puede avanzar');
  }
  const permitidos = TRANSICIONES[actual.estado] || [];
  if (!permitidos.includes(nuevoEstado)) {
    throw new Error(`No se puede pasar de «${actual.estado}» a «${nuevoEstado}»`);
  }
}

async function leerSolicitud(codigo) {
  const filas = await consultarSolicitudes((select) => `solicitudes_web?codigo=eq.${encodeURIComponent(codigo)}&select=${select}&limit=1`);
  const fila = Array.isArray(filas) ? filas[0] : null;
  if (!fila) throw new Error(`No existe la remesa ${codigo}`);
  return deSolicitud(fila);
}

async function leerSolicitudMandaya(codigo) {
  exigirConfig();
  return leerSolicitud(codigoValido(codigo));
}

async function leerFilaOperacion(codigo) {
  const id = encodeURIComponent(codigo);
  const intentos = [
    SELECT_OPERACION,
    `${SELECT_SOLICITUD},tarjeta_cifrada,clave_version`,
    SELECT_SOLICITUD_CON_REMITENTE,
    SELECT_SOLICITUD,
  ];
  let ultimo;
  for (const select of intentos) {
    try {
      const filas = await llamar('GET', `solicitudes_web?codigo=eq.${id}&select=${select}&limit=1`);
      return Array.isArray(filas) ? filas[0] : null;
    } catch (e) {
      ultimo = e;
      if (!columnaRemitenteAusente(e) && !columnaTarjetaAusente(e)) throw e;
    }
  }
  throw ultimo;
}

// Solo para el envío al grupo operacional. El objeto `solicitud` sigue sin PAN ni sobre cifrado.
async function leerSolicitudConTarjetaParaOperacion(codigo) {
  exigirConfig();
  const id = codigoValido(codigo);
  const fila = await leerFilaOperacion(id);
  if (!fila) throw new Error(`No existe la remesa ${id}`);
  const solicitud = deSolicitud(fila);
  const desc = descifrarPanTarjeta(fila.tarjeta_cifrada, fila.clave_version);
  return {
    solicitud,
    tarjetaCompleta: desc.ok ? desc.pan : null,
    avisoTarjeta: desc.ok ? null : desc.aviso,
  };
}

async function actualizarEstadoSolicitudMandaya(codigo, nuevoEstado) {
  exigirConfig();
  const id = codigoValido(codigo);
  const actual = await leerSolicitud(id);
  transicionPermitida(actual, nuevoEstado);
  const ahora = new Date().toISOString();
  let actualizado;
  try {
    actualizado = await llamar('PATCH', `solicitudes_web?codigo=eq.${encodeURIComponent(id)}&select=${SELECT_SOLICITUD_CON_REMITENTE}`, {
      cuerpo: { estado: nuevoEstado, actualizado_en: ahora },
      prefer: 'return=representation',
    });
  } catch (e) {
    if (!columnaRemitenteAusente(e)) throw e;
    actualizado = await llamar('PATCH', `solicitudes_web?codigo=eq.${encodeURIComponent(id)}&select=${SELECT_SOLICITUD}`, {
      cuerpo: { estado: nuevoEstado, actualizado_en: ahora },
      prefer: 'return=representation',
    });
  }
  const fila = Array.isArray(actualizado) ? actualizado[0] : actualizado;
  if (fila) return deSolicitud(fila);
  return { ...actual, estado: nuevoEstado, actualizadoEn: ahora };
}

function estado() {
  return { configurado: configurado() };
}

module.exports = {
  ESTADOS, TRANSICIONES, CAMPOS_SOLICITUD, SELECT_SOLICITUD, SELECT_SOLICITUD_CON_REMITENTE,
  configurado, estado, publicarTasaMandaya, leerTasaMandaya,
  listarSolicitudesMandaya, actualizarEstadoSolicitudMandaya, leerSolicitudMandaya,
  leerSolicitudConTarjetaParaOperacion, deSolicitud, extraerRemitenteTelefono,
};
