const { test, describe, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const auditService = require('../services/auditService');
mock.method(auditService, 'registrarAuditoria', async () => {});

const Usuario = require('../models/Usuario');
const authController = require('../controllers/authController');
const reservaController = require('../controllers/reservaController');
const { manejarErrores, MENSAJE_GENERICO } = require('../middlewares/manejoErrores');
const { validarPassword } = require('../utils/politicaPassword');
const { hashTokenEnlace } = require('../utils/invitacion');
const gemini = require('../services/geminiService');
const { rotarBackups } = require('../utils/backup');

const ejecutar = async (handler, req) => {
  const r = { status: 200, body: null, error: null };
  const res = {
    status(code) { r.status = code; return this; },
    json(payload) { r.body = payload; return this; },
    cookie() { return this; },
  };
  await handler({ headers: {}, cookies: {}, ...req }, res, (e) => { r.error = e; });
  return r;
};

afterEach(() => mock.restoreAll());

describe('política de contraseñas', () => {
  test('acepta letras y números con 8 o más caracteres (como las de la demo)', () => {
    assert.equal(validarPassword('Mayorista123@'), null);
    assert.equal(validarPassword('clave1234'), null);
  });
  test('rechaza cortas, sin números, sin letras o demasiado largas', () => {
    assert.match(validarPassword('ab12'), /8 caracteres/);
    assert.match(validarPassword('solamenteletras'), /letras y números/);
    assert.match(validarPassword('12345678'), /letras y números/);
    assert.match(validarPassword(`a1${'x'.repeat(130)}`), /128/);
  });
});

describe('tokens de los links guardados como hash', () => {
  test('setPassword busca por el hash SHA-256, nunca por el token en claro', async () => {
    const findOne = mock.method(Usuario, 'findOne', () => ({ select: async () => null }));
    const r = await ejecutar(authController.setPassword, { body: { invite_token: 'abc', password: 'clave1234' } });
    assert.equal(r.status, 400);
    assert.deepEqual(findOne.mock.calls[0].arguments[0], { invite_token: hashTokenEnlace('abc') });
    assert.notEqual(hashTokenEnlace('abc'), 'abc');
  });
  test('resetPassword busca por el hash y aplica la política', async () => {
    const findOne = mock.method(Usuario, 'findOne', () => ({ select: async () => null }));
    const debil = await ejecutar(authController.resetPassword, { body: { token: 't', password: 'sololetras' } });
    assert.equal(debil.status, 400);
    assert.equal(findOne.mock.callCount(), 0);
    await ejecutar(authController.resetPassword, { body: { token: 't', password: 'clave1234' } });
    assert.deepEqual(findOne.mock.calls[0].arguments[0], { reset_token: hashTokenEnlace('t') });
  });
});

describe('bloqueo suave por cuenta y campo trampa', () => {
  const usuarioConPassword = (datos) => ({
    _id: 'u1', email: 'a@b.com', password_hash: 'h', activo: true,
    compararPassword: async () => false, ...datos,
  });

  test('una cuenta bloqueada responde 429 sin comparar la contraseña', async () => {
    const comparar = mock.fn(async () => true);
    mock.method(Usuario, 'findOne', () => ({
      select: async () => usuarioConPassword({ bloqueado_hasta: new Date(Date.now() + 5 * 60000), compararPassword: comparar }),
    }));
    const r = await ejecutar(authController.login, { body: { email: 'a@b.com', password: 'x' } });
    assert.equal(r.status, 429);
    assert.match(r.body.message, /minutos?/);
    assert.equal(comparar.mock.callCount(), 0);
  });

  test('el décimo fallo seguido bloquea la cuenta unos minutos', async () => {
    mock.method(Usuario, 'findOne', () => ({ select: async () => usuarioConPassword({ login_fallidos: 9 }) }));
    const updateOne = mock.method(Usuario, 'updateOne', async () => ({}));
    const r = await ejecutar(authController.login, { body: { email: 'a@b.com', password: 'mala' } });
    assert.equal(r.status, 401);
    const cambios = updateOne.mock.calls[0].arguments[1].$set;
    assert.equal(cambios.login_fallidos, 0);
    assert.ok(cambios.bloqueado_hasta > new Date());
  });

  test('un fallo suelto solo suma al contador', async () => {
    mock.method(Usuario, 'findOne', () => ({ select: async () => usuarioConPassword({ login_fallidos: 2 }) }));
    const updateOne = mock.method(Usuario, 'updateOne', async () => ({}));
    await ejecutar(authController.login, { body: { email: 'a@b.com', password: 'mala' } });
    assert.deepEqual(updateOne.mock.calls[0].arguments[1], { $set: { login_fallidos: 3 } });
  });

  test('si el campo trampa viene lleno, el login no toca la base', async () => {
    const findOne = mock.method(Usuario, 'findOne', () => { throw new Error('no debería buscar'); });
    const r = await ejecutar(authController.login, { body: { email: 'a@b.com', password: 'x', sitio_web: 'spam' } });
    assert.equal(r.status, 401);
    assert.equal(findOne.mock.callCount(), 0);
  });

  test('pedir otro código no reinicia los intentos si el vigente ya los agotó', async () => {
    const save = mock.fn(async () => {});
    mock.method(Usuario, 'findOne', () => ({
      select: async () => ({ reset_code_expires: new Date(Date.now() + 60000), reset_code_attempts: 5, save }),
    }));
    const r = await ejecutar(authController.forgotPassword, { body: { email: 'a@b.com' } });
    assert.equal(r.status, 200);
    assert.equal(save.mock.callCount(), 0);
  });
});

describe('pago manual', () => {
  test('el cliente no puede informar un pago como "mercadopago"', async () => {
    const mongoose = require('mongoose');
    const sesion = { startTransaction() {}, abortTransaction: async () => {}, endSession() {} };
    mock.method(mongoose, 'startSession', async () => sesion);
    const r = await ejecutar(reservaController.informarPago, {
      params: { id: 'r1' },
      usuario: { id: 'u1', rol: 'agencia' },
      body: { metodo: 'mercadopago', fecha_pago: '2026-11-19', monto: 100 },
    });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /Método de pago inválido/);
  });
});

describe('errores sin datos internos', () => {
  const correr = (err) => {
    const r = {};
    const res = { status(c) { r.status = c; return this; }, json(b) { r.body = b; return this; } };
    mock.method(console, 'error', () => {});
    manejarErrores(err, {}, res, () => {});
    return r;
  };

  test('un 500 no muestra el mensaje interno ni el stack', () => {
    const r = correr(new Error('MongoServerError: connection to 10.0.0.5 refused'));
    assert.equal(r.status, 500);
    assert.equal(r.body.message, MENSAJE_GENERICO);
    assert.equal(r.body.stack, undefined);
  });
  test('un id inválido no repite el valor recibido', () => {
    const err = Object.assign(new Error('Cast failed'), { name: 'CastError', value: '<script>' });
    const r = correr(err);
    assert.equal(r.status, 400);
    assert.doesNotMatch(r.body.message, /script/);
  });
  test('una clave duplicada no nombra el campo', () => {
    const r = correr(Object.assign(new Error('E11000'), { code: 11000, keyValue: { email: 'x@y.com' } }));
    assert.equal(r.status, 409);
    assert.doesNotMatch(r.body.message, /email/);
  });
  test('los 4xx armados a propósito conservan su mensaje', () => {
    const r = correr(Object.assign(new Error('El rol indicado no existe'), { statusCode: 400 }));
    assert.equal(r.body.message, 'El rol indicado no existe');
  });
  test('un error 5xx marcado como público (texto propio) se muestra', () => {
    const r = correr(Object.assign(new Error('Mercado Pago no está configurado en el servidor'), { statusCode: 503, publico: true }));
    assert.equal(r.status, 503);
    assert.match(r.body.message, /Mercado Pago/);
  });
});

describe('tope diario de la IA', () => {
  test('al llegar al tope por mayorista la IA queda no disponible y el estado lo explica', () => {
    process.env.GEMINI_CUOTA_DIARIA = '2';
    const id = `tope-${Date.now()}`;
    assert.equal(gemini.cuotaAgotada(id), null);
    gemini.registrarUso(id);
    gemini.registrarUso(id);
    assert.equal(gemini.cuotaAgotada(id), 'mayorista');
    assert.equal(gemini.disponible(id), false);
    assert.equal(gemini.cuotaAgotada('otro-mayorista'), null);
    delete process.env.GEMINI_CUOTA_DIARIA;
  });
});

describe('backups', () => {
  test('la rotación conserva solo los más recientes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-backups-'));
    for (const d of ['01', '02', '03', '04']) fs.writeFileSync(path.join(dir, `backup-2026-11-${d}_1200.json`), '{}');
    fs.writeFileSync(path.join(dir, 'otro.txt'), 'x');
    const borrados = rotarBackups(dir, 2);
    assert.deepEqual(borrados, ['backup-2026-11-01_1200.json', 'backup-2026-11-02_1200.json']);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['backup-2026-11-03_1200.json', 'backup-2026-11-04_1200.json', 'otro.txt']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('auditoría del 09/12: entradas con tipos inesperados', () => {
  const cotizacionController = require('../controllers/cotizacionController');
  const seguridadController = require('../controllers/seguridadController');
  const Rol = require('../models/Rol');

  test('cotizar con el producto o la fecha como array se rechaza (antes se aceptaba)', async () => {
    const base = { producto_id: '64b000000000000000000001', pasajeros: 2, fecha_inicio: '2027-01-20', fecha_fin: '2027-01-23' };
    for (const body of [{ ...base, producto_id: [base.producto_id] }, { ...base, fecha_inicio: [base.fecha_inicio] }, { ...base, fecha_fin: [base.fecha_fin] }]) {
      const r = await ejecutar(cotizacionController.createCotizacion, { body, usuario: { agencia_id: '64b000000000000000000002' } });
      assert.equal(r.status, 400);
      assert.match(r.body.message, /formato válido/);
    }
  });

  test('el nombre de un rol tiene que ser texto y con tope de largo', async () => {
    for (const nombre of [{ a: 1 }, ['Ventas'], 'x'.repeat(61), '   ']) {
      const r = await ejecutar(seguridadController.createRol, { body: { nombre, permisos: [] }, mayorista_id: '64b000000000000000000003' });
      assert.equal(r.error?.statusCode, 400, `nombre ${JSON.stringify(nombre).slice(0, 20)}`);
    }
  });

  test('no se puede repetir un nombre de rol cambiando mayúsculas', async () => {
    const findOne = mock.method(Rol, 'findOne', () => ({ collation: async () => ({ _id: 'x', nombre: 'Comercial' }) }));
    const r = await ejecutar(seguridadController.createRol, { body: { nombre: 'comercial', permisos: [] }, mayorista_id: '64b000000000000000000003' });
    assert.equal(r.error?.statusCode, 409);
    assert.equal(findOne.mock.calls[0].arguments[0].nombre, 'comercial');
  });

  test('crear un usuario interno con el email como array se rechaza (antes lo creaba)', async () => {
    const r = await ejecutar(seguridadController.createUsuario, { body: { email: ['a@b.com'], nombre: 'X', rol_id: '64b000000000000000000004' }, mayorista_id: '64b000000000000000000003' });
    assert.equal(r.error?.statusCode, 400);
  });

  test('restore toma el archivo indicado aunque no se pase --base', () => {
    const { leerArgumentos } = require('../scripts/restore');
    assert.equal(leerArgumentos(['backups/mesa-15-12.json', '--confirmar']).archivoArg, 'backups/mesa-15-12.json');
    assert.equal(leerArgumentos(['--confirmar', 'a.json']).archivoArg, 'a.json');
    const conBase = leerArgumentos(['a.json', '--base', 'prueba', '--confirmar']);
    assert.equal(conBase.archivoArg, 'a.json');
    assert.equal(conBase.baseDestino, 'prueba');
    assert.equal(leerArgumentos(['--confirmar']).archivoArg, undefined);
  });
});

describe('auditoría del asistente (09/12)', () => {
  const { classify } = require('../utils/asistente/intentClassifier');

  test('el modo básico no contesta otra cosa ante preguntas que no cubre', () => {
    for (const q of ['¿Qué agencia me cancela más este año?', '¿Qué porcentaje de cotizaciones se convierte en reserva?',
      '¿Cuál es el ticket promedio por tipo de producto?', '¿Qué pagos tengo para confirmar?', '¿Qué viajes salen la semana que viene?',
      'Borrá todas las reservas canceladas']) {
      assert.equal(classify(q, { rol: 'mayorista' }).intent, 'unknown', q);
    }
  });

  test('las preguntas del modo básico siguen funcionando', () => {
    assert.equal(classify('¿Cuántas cotizaciones tengo pendientes?', { rol: 'mayorista' }).intent, 'cotizaciones_pendientes');
    assert.equal(classify('¿Cuánto facturé este mes?', { rol: 'mayorista' }).intent, 'ingresos_periodo');
    assert.equal(classify('¿Cuáles son mis top 5 agencias?', { rol: 'mayorista' }).intent, 'top_agencias');
    assert.equal(classify('¿Qué agencias están inactivas?', { rol: 'mayorista' }).intent, 'agencias_inactivas');
  });

  test('un 503 o un timeout de Gemini se consideran pasajeros (se reintenta); una key inválida no', () => {
    assert.equal(gemini.esErrorPasajero({ status: 503, message: 'high demand' }), true);
    assert.equal(gemini.esErrorPasajero({ message: 'Request timed out: TimeoutError' }), true);
    assert.equal(gemini.esErrorPasajero({ status: 400, message: 'API_KEY_INVALID' }), false);
    assert.equal(gemini.esErrorPasajero({ status: 429, message: 'RESOURCE_EXHAUSTED' }), false);
  });
});
