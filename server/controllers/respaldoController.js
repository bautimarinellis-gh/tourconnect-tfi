const {
  crearBackup,
  restaurarBackup,
  listarBackups,
  leerMeta,
  rutaRespaldo,
  automaticoActivo,
  cifradoActivo,
  cantidadAConservar,
} = require('../utils/backup');
const { registrarAuditoria } = require('../services/auditService');
const Usuario = require('../models/Usuario');

/**
 * Respaldos de la base, gestionados por el administrador de la plataforma.
 *
 * El admin administra los respaldos pero no ve los datos de los mayoristas:
 * la API solo expone metadatos (fecha, tipo, autor, cantidades, tamaño) y el
 * archivo que se descarga está cifrado con la clave del servidor.
 */

// Al restaurar desde la pantalla no se pisan:
//  - auditlogs: el registro de lo que pasó no se reescribe (y debe quedar
//    constancia de la propia restauración);
//  - tokenrevocados: si no, volverían a valer sesiones ya cerradas.
const NO_SE_RESTAURAN = ['auditlogs', 'tokenrevocados'];
const CONFIRMACION = 'RESTAURAR';

const error = (message, statusCode) => Object.assign(new Error(message), { statusCode });
/** Quién hizo el respaldo (el token no trae el email: se lee de la base). */
const autorDe = async (req) => {
  const usuario = await Usuario.findById(req.usuario.id).select('email').lean();
  return { id: req.usuario.id, email: usuario?.email ?? null };
};
/** Lo que se devuelve al cliente: sin la ruta en disco. */
const publico = ({ archivo, ...meta }) => meta;

/**
 * @desc    Respaldos existentes y estado de la política de respaldos
 * @route   GET /api/v1/admin/respaldos
 * @access  Private/Admin
 */
exports.listar = (req, res) => {
  const respaldos = listarBackups().map((nombre) => leerMeta(nombre)).reverse();
  const ultimoAutomatico = respaldos.find((r) => r.tipo === 'automatico') ?? null;
  res.json({
    success: true,
    data: {
      respaldos,
      estado: {
        automatico: automaticoActivo(),
        cifrado: cifradoActivo(),
        conservar: cantidadAConservar(),
        ultimo: respaldos[0]?.fecha ?? null,
        ultimo_automatico: ultimoAutomatico?.fecha ?? null,
        no_se_restauran: NO_SE_RESTAURAN,
      },
    },
  });
};

/**
 * @desc    Crear un respaldo ahora
 * @route   POST /api/v1/admin/respaldos
 * @access  Private/Admin
 */
exports.crear = async (req, res, next) => {
  try {
    const meta = await crearBackup({ tipo: 'manual', autor: await autorDe(req) });
    registrarAuditoria({
      req,
      accion: 'RESPALDO_CREADO',
      entidad_afectada: 'Respaldo',
      detalle: { archivo: meta.nombre, documentos: meta.documentos, colecciones: meta.colecciones, cifrado: meta.cifrado },
    });
    res.status(201).json({ success: true, data: publico(meta) });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Descargar un respaldo (el archivo va cifrado)
 * @route   GET /api/v1/admin/respaldos/:nombre/descargar
 * @access  Private/Admin
 */
exports.descargar = (req, res, next) => {
  const archivo = rutaRespaldo(req.params.nombre);
  if (!archivo) return next(error('Respaldo no encontrado', 404));

  registrarAuditoria({
    req,
    accion: 'RESPALDO_DESCARGADO',
    entidad_afectada: 'Respaldo',
    detalle: { archivo: req.params.nombre },
  });
  res.download(archivo, req.params.nombre, { headers: { 'Cache-Control': 'no-store' } }, (err) => {
    if (err && !res.headersSent) next(err);
  });
};

/**
 * @desc    Restaurar un respaldo. Antes se guarda un respaldo del estado actual.
 * @route   POST /api/v1/admin/respaldos/:nombre/restaurar
 * @access  Private/Admin
 */
exports.restaurar = async (req, res, next) => {
  try {
    const archivo = rutaRespaldo(req.params.nombre);
    if (!archivo) throw error('Respaldo no encontrado', 404);
    if (req.body?.confirmacion !== CONFIRMACION) {
      throw error(`Para restaurar hay que escribir ${CONFIRMACION} como confirmación.`, 400);
    }

    // Red de seguridad: si la restauración no era lo que se quería, se puede
    // volver al estado de recién con este respaldo.
    const previo = await crearBackup({ tipo: 'previo_restauracion', autor: await autorDe(req) });
    const resultado = await restaurarBackup(archivo, { excluir: NO_SE_RESTAURAN });

    await registrarAuditoria({
      req,
      accion: 'RESPALDO_RESTAURADO',
      entidad_afectada: 'Respaldo',
      detalle: {
        archivo: req.params.nombre,
        fecha_respaldo: resultado.fecha_respaldo,
        documentos: resultado.documentos,
        colecciones: resultado.colecciones,
        respaldo_previo: previo.nombre,
      },
    });
    res.json({ success: true, data: { ...resultado, respaldo_previo: previo.nombre } });
  } catch (err) {
    next(err);
  }
};
