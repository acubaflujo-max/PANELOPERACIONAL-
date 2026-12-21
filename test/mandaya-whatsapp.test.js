const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flujo-mandaya-wa-'));
process.env.FLUJOBOT_DATA = DIR;
delete process.env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL;

const GRUPO = '120363012345678901@g.us';
const PAN = '9205123456789012';
const PAN_FMT = '9205 1234 5678 9012';

function cifrarPanMandaya(pan, version = 1, semilla = process.env.MANDAYA_KMS_SEMILLA || 'mandaya-kms-stub-local') {
  const kek = Buffer.from(crypto.hkdfSync(
    'sha256',
    Buffer.from(String(semilla), 'utf8'),
    Buffer.from('mandaya-kms-stub', 'utf8'),
    Buffer.from(`kek-v${version}`, 'utf8'),
    32,
  ));
  const dek = crypto.randomBytes(32);
  const ivPan = crypto.randomBytes(12);
  const cPan = crypto.createCipheriv('aes-256-gcm', dek, ivPan);
  const panCifrado = Buffer.concat([cPan.update(Buffer.from(pan, 'utf8')), cPan.final()]);
  const tagPan = cPan.getAuthTag();
  const ivDek = crypto.createHmac('sha256', kek).update(dek).digest().subarray(0, 12);
  const cDek = crypto.createCipheriv('aes-256-gcm', kek, ivDek);
  const dekCifrado = Buffer.concat([cDek.update(dek), cDek.final()]);
  const tagDek = cDek.getAuthTag();
  dek.fill(0);
  return JSON.stringify({
    v: 1,
    pan_cifrado: panCifrado.toString('base64'),
    dek_cifrada: Buffer.concat([ivDek, tagDek, dekCifrado]).toString('base64'),
    iv: ivPan.toString('base64'),
    auth_tag: tagPan.toString('base64'),
    ult4: pan.slice(-4),
  });
}

function solicitud(extra = {}) {
  return {
    codigo: 'MND-1001',
    montoBrl: 150,
    tasaCup: 190,
    montoCup: 28500,
    estado: 'pix_recibido',
    beneficiarioNombre: 'Ana Pérez',
    beneficiarioTelefono: '5355555555',
    beneficiarioUlt4: '4242',
    remitenteTelefono: '554899998888',
    tarjetaCifrada: 'PAN-COMPLETO-NO-DEBE-SALIR',
    tokenClienteHash: 'hash-secreto',
    creadoEn: '2026-12-21T10:00:00.000Z',
    actualizadoEn: '2026-12-21T13:00:00.000Z',
    ...extra,
  };
}

function fila(extra = {}) {
  return {
    codigo: 'MND-1001',
    monto_brl: 150,
    tasa_cup: 190,
    monto_cup: 28500,
    estado: 'pix_recibido',
    motivo_cancelacion: null,
    revision_pendiente: false,
    vence_en: '2026-12-22T12:00:00.000Z',
    beneficiario_nombre: 'Ana Pérez',
    beneficiario_direccion: 'Calle 1, La Habana',
    beneficiario_telefono: '5355555555',
    beneficiario_ult4: '4242',
    tarjeta_cifrada: 'PAN-COMPLETO-NO-DEBE-SALIR',
    token_cliente_hash: 'hash-secreto',
    pix: 'pix-copia',
    mensaje_socio: '',
    remitente_telefono: '554899998888',
    creado_en: '2026-12-21T10:00:00.000Z',
    actualizado_en: '2026-12-21T10:00:00.000Z',
    ...extra,
  };
}

async function postgrestFalso() {
  const db = {
    solicitudes: [
      fila(),
      fila({ codigo: 'MND-1002', estado: 'en_proceso_transferencia', remitente_telefono: '554811110000', creado_en: '2026-12-21T11:00:00.000Z' }),
    ],
  };
  const peticiones = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const cuerpo = [];
    req.on('data', (d) => cuerpo.push(d));
    req.on('end', () => {
      const texto = Buffer.concat(cuerpo).toString();
      const json = texto ? JSON.parse(texto) : null;
      peticiones.push({ method: req.method, url: req.url, headers: req.headers, body: json });
      const responder = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(data === undefined ? '' : JSON.stringify(data));
      };
      if (req.headers['accept-profile'] !== 'mandaya' || req.headers['content-profile'] !== 'mandaya') {
        return responder(406, { message: 'perfil mandaya obligatorio' });
      }
      const tabla = u.pathname.replace('/rest/v1/', '');
      if (['lotes', 'envios', 'gastos', 'tasas', 'ajustes'].includes(tabla)) {
        return responder(500, { message: 'no se deben tocar las tablas public' });
      }
      if (tabla === 'tasas_publicadas' && req.method === 'GET') return responder(200, []);
      if (tabla === 'solicitudes_web' && req.method === 'GET') {
        let filas = [...db.solicitudes];
        const codigo = u.searchParams.get('codigo');
        if (codigo) filas = filas.filter((f) => f.codigo === codigo.replace(/^eq\./, ''));
        const select = (u.searchParams.get('select') || '').split(',').filter(Boolean);
        return responder(200, filas.map((f) => Object.fromEntries(select.map((k) => [k, f[k]]))));
      }
      if (tabla === 'solicitudes_web' && req.method === 'PATCH') {
        const codigo = (u.searchParams.get('codigo') || '').replace(/^eq\./, '');
        const i = db.solicitudes.findIndex((f) => f.codigo === codigo);
        if (i < 0) return responder(404, { message: 'no existe' });
        db.solicitudes[i] = { ...db.solicitudes[i], ...json };
        const select = (u.searchParams.get('select') || '').split(',').filter(Boolean);
        const row = db.solicitudes[i];
        return responder(200, [Object.fromEntries(select.map((k) => [k, row[k]]))]);
      }
      return responder(404, { message: `ruta ${tabla}` });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.db = db;
  srv.peticiones = peticiones;
  srv.url = `http://127.0.0.1:${srv.address().port}`;
  return srv;
}

async function evolutionFalso({ conectado = true, fallarEnvio = false } = {}) {
  const enviados = [];
  const srv = http.createServer((req, res) => {
    const cuerpo = [];
    req.on('data', (d) => cuerpo.push(d));
    req.on('end', () => {
      const texto = Buffer.concat(cuerpo).toString();
      const json = texto ? JSON.parse(texto) : null;
      const responder = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url.startsWith('/instance/connectionState/')) {
        return responder(200, { instance: { state: conectado ? 'open' : 'close' } });
      }
      if (req.url.startsWith('/group/fetchAllGroups/')) {
        return responder(200, [{ id: GRUPO, subject: 'MANDA YA Operaciones' }]);
      }
      if (req.method === 'POST' && req.url.startsWith('/message/sendText/')) {
        if (fallarEnvio) return responder(500, { message: 'envio fallido' });
        enviados.push({ number: json.number, text: json.text || json.textMessage?.text });
        return responder(200, { ok: true });
      }
      return responder(404, { message: req.url });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.enviados = enviados;
  srv.url = `http://127.0.0.1:${srv.address().port}`;
  return srv;
}

function puertoLibre() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close((e) => (e ? reject(e) : resolve(p)));
    });
  });
}

async function esperarPanel(base) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/login`);
      if (r.status === 200 || r.status === 302 || r.status === 401) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('el panel no arrancó');
}

async function arrancarPanel(extraEnv = {}) {
  const port = await puertoLibre();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'flujo-panel-wa-'));
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    FLUJOBOT_DATA: data,
    PANEL_PASSWORD: '',
    SUPABASE_URL: extraEnv.SUPABASE_URL || '',
    SUPABASE_SECRET_KEY: extraEnv.SUPABASE_SECRET_KEY || '',
    SUPABASE_SERVICE_ROLE_KEY: extraEnv.SUPABASE_SERVICE_ROLE_KEY || extraEnv.SUPABASE_SECRET_KEY || '',
    N8N_TASA_URL: '',
    N8N_TASA_TOKEN: '',
    EVOLUTION_URL: extraEnv.EVOLUTION_URL || '',
    EVOLUTION_APIKEY: extraEnv.EVOLUTION_APIKEY || 'clave-evolution',
    EVOLUTION_INSTANCE: extraEnv.EVOLUTION_INSTANCE || 'flujo',
    MANDAYA_KMS_SEMILLA: extraEnv.MANDAYA_KMS_SEMILLA || process.env.MANDAYA_KMS_SEMILLA || '',
  };
  delete env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL;
  if (extraEnv.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL !== undefined) {
    env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL = extraEnv.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL;
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try { await esperarPanel(base); } catch (e) {
    child.kill();
    throw e;
  }
  return { child, base, data, stop: () => { child.kill(); fs.rmSync(data, { recursive: true, force: true }); } };
}

async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  return { r, j };
}

test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

test('el formulario operacional incluye los datos de la remesa y nunca el PAN completo', () => {
  const wa = require('../src/mandayaWhatsapp');
  const texto = wa.formatearFormularioOperacional(solicitud({
    beneficiarioUlt4: '4242',
    tarjetaCifrada: '4111111111111111',
  }));
  assert.match(texto, /📋 NUEVA REMESA MANDA YA/);
  assert.match(texto, /MND-1001/);
  assert.match(texto, /R\$ 150,00/);
  assert.match(texto, /1 BRL = 190,0 CUP/);
  assert.match(texto, /28500 CUP/);
  assert.match(texto, /Ana Pérez/);
  assert.match(texto, /5355555555/);
  assert.match(texto, /•••• 4242/);
  assert.match(texto, /554899998888/);
  assert.doesNotMatch(texto, /4111111111111111/);
  assert.doesNotMatch(texto, /PAN-COMPLETO/);
  assert.doesNotMatch(texto, /hash-secreto/);
  assert.doesNotMatch(texto, /tarjeta_cifrada|token_cliente_hash|tarjetaCifrada/);
});

test('el comprobante del cliente cambia según aceptación o entrega y oculta el PAN', () => {
  const wa = require('../src/mandayaWhatsapp');
  const aceptada = wa.formatearComprobanteCliente(solicitud(), 'en_proceso_transferencia');
  assert.match(aceptada, /¡Tu pago PIX fue confirmado y tu remesa está en camino!/);
  assert.match(aceptada, /MND-1001/);
  assert.match(aceptada, /R\$ 150,00/);
  assert.match(aceptada, /28500 CUP/);
  assert.match(aceptada, /Ana Pérez/);
  assert.match(aceptada, /•••• 4242/);
  const entregada = wa.formatearComprobanteCliente(solicitud({ estado: 'entregada' }), 'entregada');
  assert.match(entregada, /¡Tu remesa fue entregada en la tarjeta!/);
  assert.doesNotMatch(entregada, /PAN-COMPLETO|4111111111111111|hash-secreto/);
});

test('al aceptar se envía el formulario al grupo y el comprobante al remitente', async () => {
  const wa = require('../src/mandayaWhatsapp');
  const enviados = [];
  const enviar = async (id, texto) => { enviados.push({ id, texto }); };
  const n = await wa.notificarCambioEstado(solicitud(), 'en_proceso_transferencia', { enviar, grupoId: GRUPO });
  assert.strictEqual(n.grupoOperacional.enviado, true);
  assert.strictEqual(n.cliente.enviado, true);
  assert.strictEqual(enviados.length, 2);
  assert.strictEqual(enviados[0].id, GRUPO);
  assert.match(enviados[0].texto, /NUEVA REMESA MANDA YA/);
  assert.match(enviados[0].texto, /•••• 4242/);
  assert.doesNotMatch(enviados[0].texto, /PAN-COMPLETO/);
  assert.strictEqual(enviados[1].id, '554899998888');
  assert.match(enviados[1].texto, /pago PIX fue confirmado/);
});

test('al entregar se envía el comprobante al remitente y no se reenvía el formulario', async () => {
  const wa = require('../src/mandayaWhatsapp');
  const enviados = [];
  const enviar = async (id, texto) => { enviados.push({ id, texto }); };
  const n = await wa.notificarCambioEstado(solicitud({ estado: 'entregada' }), 'entregada', { enviar, grupoId: GRUPO });
  assert.strictEqual(n.grupoOperacional.enviado, false);
  assert.strictEqual(n.cliente.enviado, true);
  assert.strictEqual(enviados.length, 1);
  assert.strictEqual(enviados[0].id, '554899998888');
  assert.match(enviados[0].texto, /entregada en la tarjeta/);
});

test('si WhatsApp falla o no hay grupo, la notificación no lanza y reporta el error', async () => {
  const wa = require('../src/mandayaWhatsapp');
  const enviar = async () => { throw new Error('WhatsApp no está conectado. Ve a Ajustes → WhatsApp y escanea el QR con el teléfono del bot.'); };
  const fallo = await wa.notificarCambioEstado(solicitud(), 'en_proceso_transferencia', { enviar, grupoId: GRUPO });
  assert.strictEqual(fallo.grupoOperacional.enviado, false);
  assert.match(fallo.grupoOperacional.error, /WhatsApp no está conectado/);
  assert.strictEqual(fallo.cliente.enviado, false);

  const sinGrupo = await wa.notificarCambioEstado(solicitud(), 'en_proceso_transferencia', { enviar, grupoId: '' });
  assert.strictEqual(sinGrupo.grupoOperacional.enviado, false);
  assert.match(sinGrupo.grupoOperacional.error, /grupo operacional/);
});

test('el grupo operacional se guarda en FLUJOBOT_DATA y la variable de entorno tiene prioridad', () => {
  const wa = require('../src/mandayaWhatsapp');
  const guardado = wa.guardarGrupoOperacional(GRUPO);
  assert.strictEqual(guardado.grupoOperacional, GRUPO);
  assert.strictEqual(guardado.desdeEntorno, false);
  const archivo = JSON.parse(fs.readFileSync(path.join(DIR, 'mandaya-whatsapp.json'), 'utf8'));
  assert.strictEqual(archivo.grupoOperacional, GRUPO);

  process.env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL = '120363099999999999@g.us';
  assert.strictEqual(wa.leerGrupoOperacional(), '120363099999999999@g.us');
  assert.throws(() => wa.guardarGrupoOperacional(GRUPO), /MANDAYA_WHATSAPP_GRUPO_OPERACIONAL/);
  delete process.env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL;
  assert.strictEqual(wa.leerGrupoOperacional(), GRUPO);
});

test('el panel acepta la remesa, envía WhatsApp y no revierte el estado si Evolution falla', async () => {
  const db = await postgrestFalso();
  const evo = await evolutionFalso();
  const panel = await arrancarPanel({
    SUPABASE_URL: db.url,
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_mandaya_prueba',
    EVOLUTION_URL: evo.url,
  });
  try {
    const grupo = await postJson(`${panel.base}/api/mandaya/whatsapp/grupo`, { grupoOperacional: GRUPO });
    assert.strictEqual(grupo.r.status, 200, grupo.j.error);
    assert.strictEqual(grupo.j.grupoOperacional, GRUPO);
    assert.ok(fs.existsSync(path.join(panel.data, 'mandaya-whatsapp.json')));

    const aceptar = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, { estado: 'en_proceso_transferencia' });
    assert.strictEqual(aceptar.r.status, 200, aceptar.j.error);
    assert.strictEqual(aceptar.j.solicitud.estado, 'en_proceso_transferencia');
    assert.strictEqual(aceptar.j.notificaciones.grupoOperacional.enviado, true);
    assert.strictEqual(aceptar.j.notificaciones.cliente.enviado, true);
    assert.strictEqual(evo.enviados.length, 2);
    assert.strictEqual(evo.enviados[0].number, GRUPO);
    assert.match(evo.enviados[0].text, /NUEVA REMESA MANDA YA/);
    assert.match(evo.enviados[0].text, /•••• 4242/);
    assert.doesNotMatch(evo.enviados[0].text, /PAN-COMPLETO|4111111111111111/);
    assert.strictEqual(evo.enviados[1].number, '554899998888');
    assert.match(evo.enviados[1].text, /pago PIX fue confirmado/);

    const entregar = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, { estado: 'entregada' });
    assert.strictEqual(entregar.r.status, 200, entregar.j.error);
    assert.strictEqual(entregar.j.solicitud.estado, 'entregada');
    assert.strictEqual(entregar.j.notificaciones.cliente.enviado, true);
    assert.match(evo.enviados[2].text, /entregada en la tarjeta/);

    const reenvio = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1002/whatsapp/grupo`, {});
    assert.strictEqual(reenvio.r.status, 200, reenvio.j.error);
    assert.match(evo.enviados.at(-1).text, /MND-1002/);

    assert.ok(db.peticiones.every((p) => p.headers['accept-profile'] === 'mandaya'));
    assert.ok(db.peticiones.every((p) => !/\/(lotes|envios|gastos|tasas|ajustes)(\?|$)/.test(p.url)));
  } finally {
    panel.stop();
    evo.close();
    db.close();
  }
});

test('el formulario operacional lleva el PAN completo descifrado y el comprobante sigue enmascarado', async () => {
  const wa = require('../src/mandayaWhatsapp');
  const kms = require('../src/mandayaKms');
  const sobre = cifrarPanMandaya(PAN);
  const desc = kms.descifrarPanTarjeta(sobre, '1');
  assert.strictEqual(desc.ok, true);
  assert.strictEqual(desc.pan, PAN);

  const formulario = wa.formatearFormularioOperacional(solicitud({ beneficiarioUlt4: '9012' }), { tarjetaCompleta: PAN });
  assert.match(formulario, /Tarjeta: 9205 1234 5678 9012/);
  assert.doesNotMatch(formulario, /tarjeta_cifrada|token_cliente_hash/);

  const enviados = [];
  const enviar = async (id, texto) => { enviados.push({ id, texto }); };
  const grupo = await wa.enviarFormularioGrupo(solicitud({ beneficiarioUlt4: '9012' }), {
    enviar, grupoId: GRUPO, tarjetaCompleta: PAN,
  });
  assert.strictEqual(grupo.enviado, true);
  assert.strictEqual(enviados[0].id, GRUPO);
  assert.match(enviados[0].texto, new RegExp(PAN_FMT));

  const cliente = await wa.enviarComprobanteCliente(solicitud({ beneficiarioUlt4: '9012' }), 'en_proceso_transferencia', { enviar });
  assert.strictEqual(cliente.enviado, true);
  assert.match(enviados[1].texto, /•••• 9012/);
  assert.doesNotMatch(enviados[1].texto, /9205 1234 5678 9012|9205123456789012/);
});

test('si falta o está corrupta tarjeta_cifrada, el formulario cae a ult4 sin fallar', async () => {
  const wa = require('../src/mandayaWhatsapp');
  const kms = require('../src/mandayaKms');
  assert.strictEqual(kms.descifrarPanTarjeta(null, '1').ok, false);
  assert.strictEqual(kms.descifrarPanTarjeta('{no-json', '1').ok, false);
  assert.strictEqual(kms.descifrarPanTarjeta(JSON.stringify({ v: 1, pan_cifrado: 'xx' }), '1').ok, false);

  const texto = wa.formatearFormularioOperacional(solicitud({ beneficiarioUlt4: '4242' }));
  assert.match(texto, /Tarjeta: •••• 4242/);
  assert.doesNotMatch(texto, /9205123456789012/);

  const enviados = [];
  const r = await wa.enviarFormularioGrupo(solicitud(), {
    enviar: async (id, t) => { enviados.push({ id, texto: t }); },
    grupoId: GRUPO,
    avisoTarjeta: 'No se pudo descifrar la tarjeta; se envió enmascarada.',
  });
  assert.strictEqual(r.enviado, true);
  assert.match(r.aviso, /enmascarada/);
  assert.match(enviados[0].texto, /•••• 4242/);
});

test('al aceptar, el grupo recibe el PAN y el JSON del panel nunca lo filtra', async () => {
  const sobre = cifrarPanMandaya(PAN);
  const db = await postgrestFalso();
  db.db.solicitudes[0].tarjeta_cifrada = sobre;
  db.db.solicitudes[0].clave_version = '1';
  db.db.solicitudes[0].beneficiario_ult4 = '9012';
  db.db.solicitudes[1].tarjeta_cifrada = sobre;
  db.db.solicitudes[1].clave_version = '1';
  db.db.solicitudes[1].beneficiario_ult4 = '9012';
  const evo = await evolutionFalso();
  const panel = await arrancarPanel({
    SUPABASE_URL: db.url,
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_mandaya_prueba',
    EVOLUTION_URL: evo.url,
  });
  try {
    await postJson(`${panel.base}/api/mandaya/whatsapp/grupo`, { grupoOperacional: GRUPO });

    const lista = await (await fetch(`${panel.base}/api/mandaya/estado`)).json();
    const jsonLista = JSON.stringify(lista);
    assert.doesNotMatch(jsonLista, /9205123456789012|9205 1234 5678 9012|tarjeta_cifrada|tarjetaCifrada/);
    assert.ok(lista.solicitudes.every((s) => !('tarjeta_cifrada' in s) && !('tarjetaCifrada' in s)));

    const aceptar = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, { estado: 'en_proceso_transferencia' });
    assert.strictEqual(aceptar.r.status, 200, aceptar.j.error);
    const jsonEstado = JSON.stringify(aceptar.j);
    assert.doesNotMatch(jsonEstado, /9205123456789012|9205 1234 5678 9012|tarjeta_cifrada|tarjetaCifrada/);
    assert.strictEqual(aceptar.j.notificaciones.grupoOperacional.enviado, true);
    assert.strictEqual(evo.enviados[0].number, GRUPO);
    assert.match(evo.enviados[0].text, /Tarjeta: 9205 1234 5678 9012/);
    assert.match(evo.enviados[1].text, /•••• 9012/);
    assert.doesNotMatch(evo.enviados[1].text, /9205123456789012|9205 1234 5678 9012/);

    const reenvio = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/whatsapp/grupo`, {});
    assert.strictEqual(reenvio.r.status, 200, reenvio.j.error);
    assert.doesNotMatch(JSON.stringify(reenvio.j), /9205123456789012|tarjeta_cifrada/);
    assert.match(evo.enviados.at(-1).text, /Tarjeta: 9205 1234 5678 9012/);
  } finally {
    panel.stop();
    evo.close();
    db.close();
  }
});

test('si tarjeta_cifrada falta o está corrupta, aceptar no falla y el grupo recibe ult4', async () => {
  const db = await postgrestFalso();
  db.db.solicitudes[0].tarjeta_cifrada = '{corrupto';
  const evo = await evolutionFalso();
  const panel = await arrancarPanel({
    SUPABASE_URL: db.url,
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_mandaya_prueba',
    EVOLUTION_URL: evo.url,
  });
  try {
    await postJson(`${panel.base}/api/mandaya/whatsapp/grupo`, { grupoOperacional: GRUPO });
    const aceptar = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, { estado: 'en_proceso_transferencia' });
    assert.strictEqual(aceptar.r.status, 200, aceptar.j.error);
    assert.strictEqual(aceptar.j.solicitud.estado, 'en_proceso_transferencia');
    assert.strictEqual(aceptar.j.notificaciones.grupoOperacional.enviado, true);
    assert.match(aceptar.j.notificaciones.grupoOperacional.aviso, /enmascarada|descifrar|cifrada/);
    assert.match(evo.enviados[0].text, /•••• 4242/);
    assert.doesNotMatch(JSON.stringify(aceptar.j), /tarjeta_cifrada|9205123456789012/);
  } finally {
    panel.stop();
    evo.close();
    db.close();
  }
});

test('si WhatsApp no está conectado o no hay grupo, el estado igual se actualiza', async () => {
  const db = await postgrestFalso();
  const evo = await evolutionFalso({ conectado: false });
  const panel = await arrancarPanel({
    SUPABASE_URL: db.url,
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_mandaya_prueba',
    EVOLUTION_URL: evo.url,
  });
  try {
    const aceptar = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, { estado: 'en_proceso_transferencia' });
    assert.strictEqual(aceptar.r.status, 200, aceptar.j.error);
    assert.strictEqual(aceptar.j.solicitud.estado, 'en_proceso_transferencia');
    assert.strictEqual(db.db.solicitudes.find((s) => s.codigo === 'MND-1001').estado, 'en_proceso_transferencia');
    assert.strictEqual(aceptar.j.notificaciones.grupoOperacional.enviado, false);
    assert.match(aceptar.j.notificaciones.grupoOperacional.error, /grupo operacional|WhatsApp/);
    assert.strictEqual(evo.enviados.length, 0);

    await postJson(`${panel.base}/api/mandaya/whatsapp/grupo`, { grupoOperacional: GRUPO });
    const entregar = await postJson(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, { estado: 'entregada' });
    assert.strictEqual(entregar.r.status, 200, entregar.j.error);
    assert.strictEqual(entregar.j.solicitud.estado, 'entregada');
    assert.strictEqual(db.db.solicitudes.find((s) => s.codigo === 'MND-1001').estado, 'entregada');
    assert.strictEqual(entregar.j.notificaciones.cliente.enviado, false);
    assert.match(entregar.j.notificaciones.cliente.error, /WhatsApp no está conectado/);
  } finally {
    panel.stop();
    evo.close();
    db.close();
  }
});
