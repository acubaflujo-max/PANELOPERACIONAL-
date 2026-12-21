const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flujo-mandaya-'));
process.env.FLUJOBOT_DATA = DIR;

const CAMPOS_SEGUROS = [
  'codigo', 'monto_brl', 'tasa_cup', 'monto_cup', 'estado', 'motivo_cancelacion',
  'revision_pendiente', 'vence_en', 'beneficiario_nombre', 'beneficiario_direccion',
  'beneficiario_telefono', 'beneficiario_ult4', 'pix', 'mensaje_socio', 'creado_en', 'actualizado_en',
];

function solicitud(extra = {}) {
  return {
    codigo: 'MND-1001',
    monto_brl: 150,
    tasa_cup: 190,
    monto_cup: 28500,
    estado: 'nueva',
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
    creado_en: '2026-12-21T10:00:00.000Z',
    actualizado_en: '2026-12-21T10:00:00.000Z',
    ...extra,
  };
}

async function postgrestFalso({ fallarMandaya = false, sinColumnaRemitente = false } = {}) {
  const db = { tasas: [], solicitudes: [solicitud(), solicitud({ codigo: 'MND-1002', estado: 'pix_recibido', creado_en: '2026-12-21T11:00:00.000Z' })] };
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
      if (fallarMandaya) return responder(500, { message: 'mandaya caído' });
      const tabla = u.pathname.replace('/rest/v1/', '');
      if (['lotes', 'envios', 'gastos', 'tasas', 'ajustes'].includes(tabla)) {
        return responder(500, { message: 'no se deben tocar las tablas public' });
      }
      if (tabla === 'tasas_publicadas' && req.method === 'POST') {
        const fila = { umbral_brl: 100, monto_minimo_brl: 20, ...json };
        db.tasas.push(fila);
        return responder(201, [fila]);
      }
      if (tabla === 'tasas_publicadas' && req.method === 'GET') {
        const orden = [...db.tasas].sort((a, b) => String(b.publicada_en).localeCompare(String(a.publicada_en)));
        return responder(200, orden.slice(0, Number(u.searchParams.get('limit') || 1)));
      }
      if (tabla === 'solicitudes_web' && req.method === 'GET') {
        const selectTxt = u.searchParams.get('select') || '';
        if (sinColumnaRemitente && selectTxt.includes('remitente_telefono')) {
          return responder(400, { message: 'column solicitudes_web.remitente_telefono does not exist' });
        }
        let filas = [...db.solicitudes].sort((a, b) => String(b.creado_en).localeCompare(String(a.creado_en)));
        const codigo = u.searchParams.get('codigo');
        if (codigo) filas = filas.filter((f) => f.codigo === codigo.replace(/^eq\./, ''));
        const select = selectTxt.split(',').filter(Boolean);
        const proyectar = (f) => Object.fromEntries((select.length ? select : CAMPOS_SEGUROS).map((k) => [k, f[k]]));
        return responder(200, filas.slice(0, Number(u.searchParams.get('limit') || 100)).map(proyectar));
      }
      if (tabla === 'solicitudes_web' && req.method === 'PATCH') {
        const selectTxt = u.searchParams.get('select') || '';
        if (sinColumnaRemitente && selectTxt.includes('remitente_telefono')) {
          return responder(400, { message: 'column solicitudes_web.remitente_telefono does not exist' });
        }
        const codigo = (u.searchParams.get('codigo') || '').replace(/^eq\./, '');
        const i = db.solicitudes.findIndex((f) => f.codigo === codigo);
        if (i < 0) return responder(404, { message: 'no existe' });
        db.solicitudes[i] = { ...db.solicitudes[i], ...json };
        const select = selectTxt.split(',').filter(Boolean);
        const fila = db.solicitudes[i];
        return responder(200, [Object.fromEntries((select.length ? select : CAMPOS_SEGUROS).map((k) => [k, fila[k]]))]);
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
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'flujo-panel-'));
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    FLUJOBOT_DATA: data,
    PANEL_PASSWORD: extraEnv.PANEL_PASSWORD || '',
    SUPABASE_URL: extraEnv.SUPABASE_URL || '',
    SUPABASE_SECRET_KEY: extraEnv.SUPABASE_SECRET_KEY || '',
    SUPABASE_SERVICE_ROLE_KEY: extraEnv.SUPABASE_SERVICE_ROLE_KEY || '',
    N8N_TASA_URL: '',
    N8N_TASA_TOKEN: '',
    EVOLUTION_URL: extraEnv.EVOLUTION_URL || '',
    EVOLUTION_APIKEY: extraEnv.EVOLUTION_APIKEY || '',
    EVOLUTION_INSTANCE: extraEnv.EVOLUTION_INSTANCE || '',
  };
  delete env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL;
  if (extraEnv.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL !== undefined) {
    env.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL = extraEnv.MANDAYA_WHATSAPP_GRUPO_OPERACIONAL;
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try { await esperarPanel(base); } catch (e) {
    child.kill();
    throw e;
  }
  return { child, base, data, stop: () => { child.kill(); fs.rmSync(data, { recursive: true, force: true }); } };
}

test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

test('sin variables de entorno la sincronización queda apagada y no lanza al leer', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const mandaya = require('../src/mandaya');
  assert.strictEqual(mandaya.configurado(), false);
  assert.strictEqual(await mandaya.leerTasaMandaya(), null);
  assert.deepStrictEqual(await mandaya.listarSolicitudesMandaya(), []);
  await assert.rejects(mandaya.publicarTasaMandaya({ tasaCup: 190, tasaPequena: 188 }), /no está configurado/);
});

test('publica y lee la tasa con perfil mandaya, sin tocar tablas public', async () => {
  const srv = await postgrestFalso();
  process.env.SUPABASE_URL = srv.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_mandaya_prueba';
  delete process.env.SUPABASE_SECRET_KEY;
  const mandaya = require('../src/mandaya');
  assert.strictEqual(mandaya.configurado(), true);
  const publicada = await mandaya.publicarTasaMandaya({
    tasaCup: 191.5, tasaPequena: 189.5, usdBrl: 5.4, cupUsd: 1130, publicadaPor: 'panel_operacional',
    umbralBrl: 100, montoMinimoBrl: 20,
  });
  assert.strictEqual(publicada.tasaCup, 191.5);
  assert.strictEqual(publicada.tasaPequena, 189.5);
  const leida = await mandaya.leerTasaMandaya();
  assert.strictEqual(leida.tasaCup, 191.5);
  assert.ok(srv.peticiones.every((p) => p.headers['accept-profile'] === 'mandaya' && p.headers['content-profile'] === 'mandaya'));
  assert.ok(srv.peticiones.every((p) => !/\/(lotes|envios|gastos|tasas|ajustes)(\?|$)/.test(p.url)));
  assert.ok(srv.peticiones.some((p) => p.method === 'GET' && /order=publicada_en.desc/.test(p.url) && /limit=1/.test(p.url)));
  srv.close();
});

test('el listado pide solo campos seguros y nunca devuelve tarjeta_cifrada ni token_cliente_hash', async () => {
  const srv = await postgrestFalso();
  process.env.SUPABASE_URL = srv.url;
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_mandaya_prueba';
  const mandaya = require('../src/mandaya');
  const lista = await mandaya.listarSolicitudesMandaya();
  assert.strictEqual(lista.length, 2);
  assert.strictEqual(lista[0].codigo, 'MND-1002');
  assert.strictEqual(lista[1].beneficiarioUlt4, '4242');
  for (const s of lista) {
    assert.ok(!('tarjeta_cifrada' in s) && !('tarjetaCifrada' in s));
    assert.ok(!('token_cliente_hash' in s) && !('tokenClienteHash' in s));
    assert.ok(!JSON.stringify(s).includes('PAN-COMPLETO'));
  }
  const get = srv.peticiones.find((p) => p.method === 'GET' && p.url.includes('solicitudes_web') && !p.url.includes('codigo=eq.'));
  assert.ok(get);
  assert.match(get.url, /order=creado_en.desc/);
  assert.match(get.url, /limit=100/);
  assert.doesNotMatch(get.url, /tarjeta_cifrada|token_cliente_hash|select=\*/);
  srv.close();
});

test('transiciones válidas e inválidas, y bloqueo si el PIX venció', async () => {
  const srv = await postgrestFalso();
  process.env.SUPABASE_URL = srv.url;
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_mandaya_prueba';
  const mandaya = require('../src/mandaya');

  const pix = await mandaya.actualizarEstadoSolicitudMandaya('MND-1001', 'pix_recibido');
  assert.strictEqual(pix.estado, 'pix_recibido');
  const transf = await mandaya.actualizarEstadoSolicitudMandaya('MND-1001', 'en_proceso_transferencia');
  assert.strictEqual(transf.estado, 'en_proceso_transferencia');
  const ok = await mandaya.actualizarEstadoSolicitudMandaya('MND-1001', 'entregada');
  assert.strictEqual(ok.estado, 'entregada');

  await assert.rejects(mandaya.actualizarEstadoSolicitudMandaya('MND-1002', 'entregada'), /No se puede pasar/);
  await assert.rejects(mandaya.actualizarEstadoSolicitudMandaya('MND-1002', 'nueva'), /Estado no válido|No se puede pasar/);

  srv.db.solicitudes.push(solicitud({ codigo: 'MND-VENC', estado: 'nueva', motivo_cancelacion: 'pix_vencido' }));
  await assert.rejects(mandaya.actualizarEstadoSolicitudMandaya('MND-VENC', 'pix_recibido'), /PIX de esta remesa venció/);

  const cancel = await mandaya.actualizarEstadoSolicitudMandaya('MND-1002', 'en_proceso_transferencia');
  assert.strictEqual(cancel.estado, 'en_proceso_transferencia');
  srv.close();
});

test('GET /api/mandaya/estado exige sesión y un fallo de MANDA YA no rompe el guardado del ERP', async () => {
  const srv = await postgrestFalso({ fallarMandaya: true });
  const panel = await arrancarPanel({
    PANEL_PASSWORD: 'clave-panel',
    SUPABASE_URL: srv.url,
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_mandaya_prueba',
  });
  try {
    const sinSesion = await fetch(`${panel.base}/api/mandaya/estado`);
    assert.strictEqual(sinSesion.status, 401);

    const login = await fetch(`${panel.base}/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clave: 'clave-panel' }),
    });
    assert.strictEqual(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const guardar = await fetch(`${panel.base}/api/erp/guardar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ coleccion: 'tasas', item: { fecha: '2026-12-21', turno: 'Mañana', tasaCup: 190, tasaPequena: 188, usdBrl: 5.3, cupUsd: 1130 } }),
    });
    const cuerpo = await guardar.json();
    assert.strictEqual(guardar.status, 200, cuerpo.error);
    assert.strictEqual(cuerpo.item.tasaCup, 190);
    assert.strictEqual(cuerpo.mandayaTasaSync.ok, false);
    assert.match(cuerpo.mandayaTasaSync.motivo, /mandaya caído|MANDA YA/);
    const libro = JSON.parse(fs.readFileSync(path.join(panel.data, 'erp.json'), 'utf8'));
    assert.strictEqual(libro.tasas[0].tasaCup, 190);

    const estado = await fetch(`${panel.base}/api/mandaya/estado`, { headers: { Cookie: cookie } });
    assert.strictEqual(estado.status, 400);
  } finally {
    panel.stop();
    srv.close();
  }
});

test('el panel publica la tasa vigente y cambia el estado de una remesa', async () => {
  const srv = await postgrestFalso();
  const panel = await arrancarPanel({
    SUPABASE_URL: srv.url,
    SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.servicio',
  });
  try {
    const guardar = await fetch(`${panel.base}/api/erp/guardar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coleccion: 'tasas', item: { fecha: '2026-12-21', turno: 'Tarde', tasaCup: 192, tasaPequena: 190 } }),
    });
    const cuerpo = await guardar.json();
    assert.strictEqual(guardar.status, 200, cuerpo.error);
    assert.strictEqual(cuerpo.mandayaTasaSync.ok, true);
    assert.strictEqual(cuerpo.mandayaTasaSync.tasa.tasaCup, 192);

    const estado = await (await fetch(`${panel.base}/api/mandaya/estado`)).json();
    assert.strictEqual(estado.configurado, true);
    assert.strictEqual(estado.tasa.tasaCup, 192);
    assert.ok(estado.solicitudes.every((s) => !('tarjetaCifrada' in s) && !JSON.stringify(s).includes('PAN-COMPLETO')));

    const cambio = await fetch(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ estado: 'pix_recibido' }),
    });
    const r = await cambio.json();
    assert.strictEqual(cambio.status, 200, r.error);
    assert.strictEqual(r.solicitud.estado, 'pix_recibido');

    const malo = await fetch(`${panel.base}/api/mandaya/solicitudes/MND-1001/estado`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ estado: 'entregada' }),
    });
    assert.strictEqual(malo.status, 400);

    const jwt = srv.peticiones.find((p) => p.headers.authorization);
    assert.ok(jwt, 'la clave JWT de servicio va también en Authorization');
    assert.ok(srv.peticiones.every((p) => p.headers['accept-profile'] === 'mandaya'));
  } finally {
    panel.stop();
    srv.close();
  }
});

test('deSolicitud expone remitenteTelefono desde la columna o desde mensaje_socio', () => {
  const mandaya = require('../src/mandaya');
  const conColumna = mandaya.deSolicitud(solicitud({ remitente_telefono: '554899998888' }));
  assert.strictEqual(conColumna.remitenteTelefono, '554899998888');
  const desdeMensaje = mandaya.deSolicitud(solicitud({
    mensaje_socio: 'nota whatsapp_remitente:+55 48 99999-7777 extra',
  }));
  assert.strictEqual(desdeMensaje.remitenteTelefono, '+55 48 99999-7777');
  const sinDato = mandaya.deSolicitud(solicitud());
  assert.strictEqual(sinDato.remitenteTelefono, '');
  assert.ok(!('tarjeta_cifrada' in conColumna));
  assert.ok(!JSON.stringify(conColumna).includes('PAN-COMPLETO'));
});

test('si falta remitente_telefono en solicitudes_web, el listado no se rompe y lee el marcador', async () => {
  const srv = await postgrestFalso({ sinColumnaRemitente: true });
  srv.db.solicitudes[0].mensaje_socio = 'whatsapp_remitente:554811112222';
  process.env.SUPABASE_URL = srv.url;
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_mandaya_prueba';
  const mandaya = require('../src/mandaya');
  const lista = await mandaya.listarSolicitudesMandaya();
  const uno = lista.find((s) => s.codigo === 'MND-1001');
  assert.strictEqual(uno.remitenteTelefono, '554811112222');
  assert.ok(srv.peticiones.some((p) => p.method === 'GET' && p.url.includes('remitente_telefono')));
  assert.ok(srv.peticiones.some((p) => p.method === 'GET' && p.url.includes('solicitudes_web') && !p.url.includes('remitente_telefono')));
  assert.ok(srv.peticiones.every((p) => !/\/(lotes|envios|gastos|tasas|ajustes)(\?|$)/.test(p.url)));
  srv.close();
});
