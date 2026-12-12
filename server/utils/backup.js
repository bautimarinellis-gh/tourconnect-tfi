const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const mongoose = require('mongoose');

/**
 * Respaldos de la base en archivos locales, comprimidos y cifrados.
 *
 * El plan gratuito de Atlas no hace backups automáticos (y la replicación del
 * cluster no protege contra borrados o errores: los copia), así que el
 * sistema se encarga solo: exporta todas las colecciones a un único archivo
 * con fecha en server/backups/ (fuera del repositorio) y conserva los últimos N.
 *
 * Formato:
 *  - Se usa EJSON (el JSON extendido de Mongo) para que los ObjectId, las
 *    fechas y los decimales vuelvan con su tipo al restaurar.
 *  - Con BACKUP_CLAVE en el .env, el contenido se comprime (gzip) y se cifra
 *    con AES-256-GCM (.tcbk). La clave se deriva con scrypt y una sal por
 *    archivo; GCM además detecta si el archivo fue modificado. Quien descarga
 *    el archivo (el admin) no puede leer los datos de los mayoristas: solo el
 *    servidor, que tiene la clave, lo descifra para restaurar.
 *  - Sin BACKUP_CLAVE se guarda en JSON plano (.json), como antes.
 *  - Junto a cada respaldo va un .meta.json con datos no sensibles (fecha,
 *    tipo, autor, cantidades, tamaño) para listarlo sin descifrarlo.
 */
const { EJSON } = mongoose.mongo.BSON;

const DIR_BACKUPS = path.resolve(__dirname, '..', 'backups');
const PREFIJO = 'backup-';
const EXT_CIFRADO = '.tcbk';
const EXT_PLANO = '.json';
const EXT_META = '.meta.json';
const MAGIA = Buffer.from('TCBK1');
const LARGO_SAL = 16;
const LARGO_IV = 12;
const LARGO_TAG = 16;

/** Nombre válido de un respaldo: evita rutas como ../../.env */
const NOMBRE_VALIDO = /^backup-\d{4}-\d{2}-\d{2}_\d{4,6}\.(tcbk|json)$/;

const enteroPositivo = (valor, porDefecto) => {
  const n = Number.parseInt(valor, 10);
  return Number.isInteger(n) && n > 0 ? n : porDefecto;
};
const cantidadAConservar = () => enteroPositivo(process.env.BACKUP_CONSERVAR, 7);
const claveConfigurada = () => (process.env.BACKUP_CLAVE || '').trim();
const cifradoActivo = () => claveConfigurada().length >= 16;

/** Fecha y hora argentinas para el nombre del archivo: 2026-11-19_183045. */
const sello = (now = new Date()) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day}_${p.hour}${p.minute}${p.second}`;
};

const esRespaldo = (f) => f.startsWith(PREFIJO) && (f.endsWith(EXT_CIFRADO) || (f.endsWith(EXT_PLANO) && !f.endsWith(EXT_META)));

const listarBackups = (dir = DIR_BACKUPS) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(esRespaldo).sort();
};

const rutaMeta = (archivo) => archivo.replace(/\.(tcbk|json)$/, EXT_META);

/** Borra los respaldos más viejos (y sus .meta.json) y deja solo los últimos `conservar`. */
const rotarBackups = (dir = DIR_BACKUPS, conservar = cantidadAConservar()) => {
  const archivos = listarBackups(dir);
  const sobrantes = archivos.slice(0, Math.max(0, archivos.length - conservar));
  for (const f of sobrantes) {
    fs.unlinkSync(path.join(dir, f));
    const meta = rutaMeta(path.join(dir, f));
    if (fs.existsSync(meta)) fs.unlinkSync(meta);
  }
  return sobrantes;
};

// ── Cifrado ─────────────────────────────────────────────

const derivarClave = (sal) => crypto.scryptSync(claveConfigurada(), sal, 32);

function cifrar(texto) {
  const sal = crypto.randomBytes(LARGO_SAL);
  const iv = crypto.randomBytes(LARGO_IV);
  const cipher = crypto.createCipheriv('aes-256-gcm', derivarClave(sal), iv);
  const cuerpo = Buffer.concat([cipher.update(zlib.gzipSync(Buffer.from(texto, 'utf8'))), cipher.final()]);
  return Buffer.concat([MAGIA, sal, iv, cipher.getAuthTag(), cuerpo]);
}

function descifrar(buffer) {
  if (!cifradoActivo()) {
    throw Object.assign(new Error('Este respaldo está cifrado y el servidor no tiene configurada BACKUP_CLAVE.'), { publico: true, statusCode: 422 });
  }
  let pos = MAGIA.length;
  const sal = buffer.subarray(pos, (pos += LARGO_SAL));
  const iv = buffer.subarray(pos, (pos += LARGO_IV));
  const tag = buffer.subarray(pos, (pos += LARGO_TAG));
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', derivarClave(sal), iv);
    decipher.setAuthTag(tag);
    const comprimido = Buffer.concat([decipher.update(buffer.subarray(pos)), decipher.final()]);
    return zlib.gunzipSync(comprimido).toString('utf8');
  } catch {
    throw Object.assign(new Error('No se pudo descifrar el respaldo: el archivo fue modificado o la clave no corresponde.'), { publico: true, statusCode: 422 });
  }
}

/** Lee un respaldo (cifrado o plano) y devuelve su contenido. */
function leerContenido(archivo) {
  const buffer = fs.readFileSync(archivo);
  const texto = buffer.subarray(0, MAGIA.length).equals(MAGIA) ? descifrar(buffer) : buffer.toString('utf8');
  const contenido = EJSON.parse(texto, { relaxed: false });
  if (!contenido?.colecciones || typeof contenido.colecciones !== 'object') {
    throw Object.assign(new Error('El archivo no es un respaldo de TourConnect.'), { publico: true, statusCode: 422 });
  }
  return contenido;
}

// ── Lock: un solo respaldo o restauración a la vez ──────

let operacionEnCurso = null;
async function enExclusiva(nombre, fn) {
  if (operacionEnCurso) {
    throw Object.assign(new Error(`Ya hay una operación de respaldo en curso (${operacionEnCurso}). Esperá a que termine.`), { statusCode: 409 });
  }
  operacionEnCurso = nombre;
  try {
    return await fn();
  } finally {
    operacionEnCurso = null;
  }
}

// ── Crear / restaurar ───────────────────────────────────

/**
 * Exporta todas las colecciones de la base conectada.
 * @param {object} [opciones]
 * @param {'manual'|'automatico'|'previo_restauracion'|'consola'} [opciones.tipo]
 * @param {{id: string, email: string}|null} [opciones.autor]
 * @returns {Promise<object>} los metadatos del respaldo (incluye `archivo`, la ruta completa)
 */
const crearBackup = ({ db = mongoose.connection.db, dir = DIR_BACKUPS, tipo = 'consola', autor = null } = {}) =>
  enExclusiva('creando respaldo', async () => {
    if (!db) throw new Error('No hay conexión a la base de datos.');
    fs.mkdirSync(dir, { recursive: true });

    const colecciones = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name)
      .filter((nombre) => !nombre.startsWith('system.'))
      .sort();

    const fecha = new Date();
    const contenido = { base: db.databaseName, fecha: fecha.toISOString(), colecciones: {} };
    let documentos = 0;
    for (const nombre of colecciones) {
      const docs = await db.collection(nombre).find({}).toArray();
      contenido.colecciones[nombre] = docs;
      documentos += docs.length;
    }

    const cifrado = cifradoActivo();
    const texto = EJSON.stringify(contenido, { relaxed: false });
    const archivo = path.join(dir, `${PREFIJO}${sello(fecha)}${cifrado ? EXT_CIFRADO : EXT_PLANO}`);
    fs.writeFileSync(archivo, cifrado ? cifrar(texto) : texto);

    const meta = {
      nombre: path.basename(archivo),
      fecha: fecha.toISOString(),
      tipo,
      autor: autor ? { id: String(autor.id), email: autor.email ?? null } : null,
      base: db.databaseName,
      colecciones: colecciones.length,
      documentos,
      tamano: fs.statSync(archivo).size,
      cifrado,
    };
    fs.writeFileSync(rutaMeta(archivo), JSON.stringify(meta, null, 2));
    rotarBackups(dir);
    return { ...meta, archivo };
  });

/**
 * Restaura un respaldo: cada colección del archivo se vacía y se vuelve a
 * cargar. Las colecciones que no están en el archivo, o que se piden en
 * `excluir`, no se tocan.
 */
const restaurarBackup = (archivo, { db = mongoose.connection.db, excluir = [] } = {}) =>
  enExclusiva('restaurando respaldo', async () => {
    if (!db) throw new Error('No hay conexión a la base de datos.');
    const contenido = leerContenido(archivo);

    let documentos = 0;
    let colecciones = 0;
    for (const [nombre, docs] of Object.entries(contenido.colecciones)) {
      if (excluir.includes(nombre)) continue;
      const coleccion = db.collection(nombre);
      await coleccion.deleteMany({});
      if (docs.length > 0) await coleccion.insertMany(docs, { ordered: false });
      documentos += docs.length;
      colecciones++;
    }
    return { base: db.databaseName, origen: contenido.base, fecha_respaldo: contenido.fecha, colecciones, documentos };
  });

/** Metadatos de un respaldo. Los anteriores a los .meta.json se describen con lo que se sabe. */
function leerMeta(nombre, dir = DIR_BACKUPS) {
  const archivo = path.join(dir, nombre);
  const meta = rutaMeta(archivo);
  if (fs.existsSync(meta)) {
    try {
      return { ...JSON.parse(fs.readFileSync(meta, 'utf8')), tamano: fs.statSync(archivo).size };
    } catch { /* meta dañado: se arma uno básico */ }
  }
  const m = nombre.match(/^backup-(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})?/);
  const fecha = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}-03:00`).toISOString() : fs.statSync(archivo).mtime.toISOString();
  return {
    nombre, fecha, tipo: 'consola', autor: null, base: null, colecciones: null, documentos: null,
    tamano: fs.statSync(archivo).size, cifrado: nombre.endsWith(EXT_CIFRADO),
  };
}

/** Ruta segura de un respaldo por su nombre, o null si no es válido o no existe. */
function rutaRespaldo(nombre, dir = DIR_BACKUPS) {
  if (typeof nombre !== 'string' || !NOMBRE_VALIDO.test(nombre)) return null;
  const archivo = path.join(dir, nombre);
  return fs.existsSync(archivo) ? archivo : null;
}

/**
 * Backup diario automático (BACKUP_AUTOMATICO=true). Revisa cada hora si ya
 * hay un respaldo del día; si no, lo hace. Un fallo se registra y se reintenta
 * en la próxima revisión: nunca tira abajo el servidor.
 */
const automaticoActivo = () => process.env.BACKUP_AUTOMATICO === 'true';

const programarBackupDiario = () => {
  if (!automaticoActivo()) return null;

  const revisar = async () => {
    const hoy = sello().slice(0, 10);
    if (listarBackups().some((f) => f.startsWith(`${PREFIJO}${hoy}`) && leerMeta(f).tipo === 'automatico')) return;
    try {
      const r = await crearBackup({ tipo: 'automatico' });
      console.log(`💾 Backup diario: ${r.nombre} (${r.colecciones} colecciones, ${r.documentos} documentos${r.cifrado ? ', cifrado' : ''})`);
    } catch (error) {
      console.error('❌ Falló el backup diario:', error.message);
    }
  };

  revisar();
  const intervalo = setInterval(revisar, 60 * 60 * 1000);
  intervalo.unref();
  return intervalo;
};

module.exports = {
  DIR_BACKUPS,
  crearBackup,
  restaurarBackup,
  rotarBackups,
  listarBackups,
  leerMeta,
  rutaRespaldo,
  programarBackupDiario,
  automaticoActivo,
  cifradoActivo,
  cantidadAConservar,
  sello,
};
