const { test, describe, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');

const auditService = require('../services/auditService');
mock.method(auditService, 'registrarAuditoria', async () => {});

const backup = require('../utils/backup');
const { ObjectId } = mongoose.Types;

/** Base falsa en memoria con la forma mínima que usa utils/backup. */
function crearBaseFalsa(datos) {
  const colecciones = Object.fromEntries(Object.entries(datos).map(([k, v]) => [k, [...v]]));
  return {
    databaseName: 'tourconnect_prueba',
    listCollections: () => ({ toArray: async () => Object.keys(colecciones).map((name) => ({ name })) }),
    collection: (nombre) => ({
      find: () => ({ toArray: async () => colecciones[nombre] ?? [] }),
      deleteMany: async () => { colecciones[nombre] = []; },
      insertMany: async (docs) => { colecciones[nombre] = [...(colecciones[nombre] ?? []), ...docs]; },
    }),
    contenido: () => colecciones,
  };
}

const CLAVE = 'clave-de-prueba-de-al-menos-16-caracteres';
let dir;
const idUsuario = new ObjectId();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-respaldos-'));
  process.env.BACKUP_CLAVE = CLAVE;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.BACKUP_CLAVE;
});

const datosDePrueba = () => ({
  usuarios: [{ _id: idUsuario, email: 'secreto@agencia.com', creado: new Date('2026-12-01T10:00:00Z') }],
  reservas: [{ _id: new ObjectId(), monto: mongoose.Types.Decimal128.fromString('1234.50') }],
  auditlogs: [{ _id: new ObjectId(), accion: 'LOGIN_EXITOSO' }],
});

describe('respaldos cifrados', () => {
  test('el archivo queda cifrado: no se lee ningún dato en claro', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir, tipo: 'manual' });
    assert.equal(meta.cifrado, true);
    assert.match(meta.nombre, /\.tcbk$/);
    const bytes = fs.readFileSync(meta.archivo);
    assert.equal(bytes.subarray(0, 5).toString(), 'TCBK1');
    assert.equal(bytes.includes(Buffer.from('secreto@agencia.com')), false);
    assert.equal(bytes.includes(Buffer.from('usuarios')), false);
  });

  test('el .meta.json no incluye datos de los mayoristas, solo cantidades', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir, tipo: 'manual', autor: { id: 'a1', email: 'admin@tc.com' } });
    const texto = fs.readFileSync(meta.archivo.replace('.tcbk', '.meta.json'), 'utf8');
    assert.equal(texto.includes('secreto@agencia.com'), false);
    assert.deepEqual(
      { documentos: meta.documentos, colecciones: meta.colecciones, tipo: meta.tipo, autor: meta.autor.email },
      { documentos: 3, colecciones: 3, tipo: 'manual', autor: 'admin@tc.com' },
    );
  });

  test('restaurar descifra y devuelve los tipos de Mongo intactos', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir });
    const destino = crearBaseFalsa({ usuarios: [], reservas: [], auditlogs: [] });
    const r = await backup.restaurarBackup(meta.archivo, { db: destino });
    assert.equal(r.documentos, 3);
    const [usuario] = destino.contenido().usuarios;
    assert.equal(usuario._id._bsontype, 'ObjectId');
    assert.equal(usuario._id.toHexString(), idUsuario.toHexString());
    assert.ok(usuario.creado instanceof Date);
    assert.equal(destino.contenido().reservas[0].monto.toString(), '1234.50');
  });

  test('las colecciones excluidas no se pisan (auditoría y sesiones revocadas)', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir });
    const destino = crearBaseFalsa({ usuarios: [], reservas: [], auditlogs: [{ accion: 'RESPALDO_CREADO' }, { accion: 'LOGOUT' }] });
    await backup.restaurarBackup(meta.archivo, { db: destino, excluir: ['auditlogs', 'tokenrevocados'] });
    assert.equal(destino.contenido().auditlogs.length, 2);
    assert.equal(destino.contenido().usuarios.length, 1);
  });

  test('un archivo alterado se rechaza (GCM detecta la modificación)', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir });
    const bytes = fs.readFileSync(meta.archivo);
    bytes[bytes.length - 10] ^= 0xff;
    fs.writeFileSync(meta.archivo, bytes);
    await assert.rejects(backup.restaurarBackup(meta.archivo, { db: crearBaseFalsa({}) }), /modificado o la clave no corresponde/);
  });

  test('con otra clave no se puede descifrar', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir });
    process.env.BACKUP_CLAVE = 'otra-clave-distinta-de-16-caracteres';
    await assert.rejects(backup.restaurarBackup(meta.archivo, { db: crearBaseFalsa({}) }), /clave no corresponde/);
  });

  test('sin clave configurada se guarda en JSON y los .json viejos se siguen restaurando', async () => {
    delete process.env.BACKUP_CLAVE;
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir });
    assert.equal(meta.cifrado, false);
    assert.match(meta.nombre, /\.json$/);
    const destino = crearBaseFalsa({});
    assert.equal((await backup.restaurarBackup(meta.archivo, { db: destino })).documentos, 3);
  });

  test('solo se aceptan nombres de respaldo válidos (nada de rutas)', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir });
    assert.equal(backup.rutaRespaldo(meta.nombre, dir), meta.archivo);
    for (const malo of ['../.env', '..\\..\\.env', 'backup-2026-12-12_101010.tcbk/../../x', 'mesa-15-12.json', '', null, ['x']]) {
      assert.equal(backup.rutaRespaldo(malo, dir), null, String(malo));
    }
    assert.equal(backup.rutaRespaldo('backup-2020-01-01_000000.tcbk', dir), null);
  });

  test('no se pueden hacer dos operaciones a la vez', async () => {
    const db = crearBaseFalsa(datosDePrueba());
    const lenta = { ...db, listCollections: () => ({ toArray: () => new Promise((r) => setTimeout(() => r([{ name: 'usuarios' }]), 50)) }) };
    const primera = backup.crearBackup({ db: lenta, dir });
    await assert.rejects(backup.crearBackup({ db, dir }), (e) => e.statusCode === 409);
    await primera;
  });

  test('la rotación borra también los .meta.json de los que elimina', async () => {
    const db = crearBaseFalsa(datosDePrueba());
    for (const n of ['2026-12-01_100000', '2026-12-02_100000', '2026-12-03_100000']) {
      fs.writeFileSync(path.join(dir, `backup-${n}.tcbk`), 'x');
      fs.writeFileSync(path.join(dir, `backup-${n}.meta.json`), '{}');
    }
    backup.rotarBackups(dir, 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['backup-2026-12-03_100000.meta.json', 'backup-2026-12-03_100000.tcbk']);
    assert.ok(db);
  });
});

describe('API de respaldos del admin', () => {
  const controller = require('../controllers/respaldoController');
  const ejecutar = async (handler, req) => {
    const r = { status: 200, body: null, error: null };
    const res = {
      status(code) { r.status = code; return this; },
      json(payload) { r.body = payload; return this; },
    };
    await handler({ headers: {}, body: {}, params: {}, usuario: { id: 'u1', rol: 'admin' }, ...req }, res, (e) => { r.error = e; });
    return r;
  };

  test('restaurar sin escribir RESTAURAR se rechaza antes de tocar nada', async () => {
    const meta = await backup.crearBackup({ db: crearBaseFalsa(datosDePrueba()), dir: backup.DIR_BACKUPS, tipo: 'manual' });
    try {
      const crear = mock.method(backup, 'crearBackup');
      for (const confirmacion of [undefined, 'restaurar ', 'SI', ['RESTAURAR']]) {
        const r = await ejecutar(controller.restaurar, { params: { nombre: meta.nombre }, body: { confirmacion } });
        assert.equal(r.error?.statusCode, 400);
      }
      assert.equal(crear.mock.callCount(), 0);
    } finally {
      fs.rmSync(meta.archivo, { force: true });
      fs.rmSync(meta.archivo.replace('.tcbk', '.meta.json'), { force: true });
    }
  });

  test('un nombre inválido o inexistente da 404', async () => {
    for (const nombre of ['../../.env', 'backup-1999-01-01_000000.tcbk']) {
      const r = await ejecutar(controller.restaurar, { params: { nombre }, body: { confirmacion: 'RESTAURAR' } });
      assert.equal(r.error?.statusCode, 404);
      const d = await ejecutar(controller.descargar, { params: { nombre } });
      assert.equal(d.error?.statusCode, 404);
    }
  });

  test('el listado devuelve metadatos y el estado de la política, sin rutas del disco', async () => {
    const r = await ejecutar(controller.listar, {});
    assert.equal(r.body.success, true);
    assert.ok(Array.isArray(r.body.data.respaldos));
    assert.deepEqual(r.body.data.estado.no_se_restauran, ['auditlogs', 'tokenrevocados']);
    assert.equal(JSON.stringify(r.body).includes(backup.DIR_BACKUPS.replace(/\\/g, '\\\\')), false);
  });
});
