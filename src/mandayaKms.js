// Descifrado del PAN de MANDA YA (sobre KMS: DEK AES-256-GCM envuelta por KEK).
// Solo lo usa el servidor para el formulario del grupo operacional.
// Nunca se registra el PAN ni el sobre en logs.

const crypto = require('crypto');

const ALGORITMO = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;

function aBuffer(valor) {
  if (Buffer.isBuffer(valor)) return valor;
  if (valor instanceof Uint8Array) return Buffer.from(valor);
  if (typeof valor === 'string') {
    if (valor.startsWith('\\x')) return Buffer.from(valor.slice(2), 'hex');
    return Buffer.from(valor, 'base64');
  }
  throw new Error('Valor binario inválido');
}

function semillaKms() {
  return process.env.MANDAYA_KMS_SEMILLA || 'mandaya-kms-stub-local';
}

function derivarKek(version) {
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    Buffer.from(String(semillaKms()), 'utf8'),
    Buffer.from('mandaya-kms-stub', 'utf8'),
    Buffer.from(`kek-v${version}`, 'utf8'),
    DEK_BYTES,
  ));
}

function descifrarAesGcm(clave, cifrado, iv, authTag) {
  const decipher = crypto.createDecipheriv(ALGORITMO, clave, aBuffer(iv));
  decipher.setAuthTag(aBuffer(authTag));
  return Buffer.concat([decipher.update(aBuffer(cifrado)), decipher.final()]);
}

function desempaquetarDek(dekCifrada) {
  const datos = aBuffer(dekCifrada);
  if (datos.length < IV_BYTES + TAG_BYTES + 1) throw new Error('Sobre KMS incompleto');
  return {
    iv: datos.subarray(0, IV_BYTES),
    authTag: datos.subarray(IV_BYTES, IV_BYTES + TAG_BYTES),
    cifrado: datos.subarray(IV_BYTES + TAG_BYTES),
  };
}

function parsearSobre(tarjetaCifrada) {
  if (!tarjetaCifrada) return null;
  if (typeof tarjetaCifrada === 'object') return tarjetaCifrada;
  const texto = String(tarjetaCifrada).trim();
  if (!texto.startsWith('{')) return null;
  return JSON.parse(texto);
}

function descifrarPanTarjeta(tarjetaCifrada, claveVersion) {
  let dek;
  try {
    const sobre = parsearSobre(tarjetaCifrada);
    if (!sobre?.pan_cifrado || !sobre?.dek_cifrada || !sobre?.iv || !sobre?.auth_tag) {
      return { ok: false, pan: null, aviso: 'No hay tarjeta cifrada para esta remesa; se envió enmascarada.' };
    }
    const version = Number(claveVersion || sobre.key_version || 1) || 1;
    const partes = desempaquetarDek(sobre.dek_cifrada);
    dek = descifrarAesGcm(derivarKek(version), partes.cifrado, partes.iv, partes.authTag);
    const plano = descifrarAesGcm(dek, sobre.pan_cifrado, sobre.iv, sobre.auth_tag).toString('utf8');
    const pan = String(plano).replace(/\D/g, '');
    if (!/^\d{16}$/.test(pan)) {
      return { ok: false, pan: null, aviso: 'La tarjeta descifrada no tiene 16 dígitos; se envió enmascarada.' };
    }
    return { ok: true, pan, aviso: null };
  } catch {
    return { ok: false, pan: null, aviso: 'No se pudo descifrar la tarjeta; se envió enmascarada.' };
  } finally {
    if (dek) dek.fill(0);
  }
}

module.exports = { descifrarPanTarjeta, semillaKms };
