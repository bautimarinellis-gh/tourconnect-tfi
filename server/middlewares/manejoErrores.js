/**
 * Manejo global de errores.
 *
 * Regla: al cliente nunca le llega un detalle interno (mensajes de Mongo, del
 * driver, valores que mandó, nombres de campos, stack). El detalle completo
 * queda en el log del servidor.
 *
 * - Errores 4xx armados a propósito (`err.statusCode` < 500): su mensaje ya
 *   está pensado para el usuario y se devuelve tal cual.
 * - Errores 5xx: mensaje genérico, salvo que el error se marque `publico`
 *   (p. ej. "Mercado Pago no está configurado"), que también es un texto propio.
 */
const MENSAJE_GENERICO = 'Ocurrió un error interno. Intentá de nuevo en unos minutos.';

// eslint-disable-next-line no-unused-vars
const manejarErrores = (err, _req, res, _next) => {
  console.error('💥 Error:', err.stack || err);

  // Errores de validación de Mongoose: los mensajes son los definidos en los modelos.
  if (err.name === 'ValidationError') {
    const mensajes = Object.values(err.errors).map((e) => e.message);
    return res.status(400).json({ success: false, message: 'Error de validación', errors: mensajes });
  }

  // Id con formato inválido: no se repite el valor recibido.
  if (err.name === 'CastError') {
    return res.status(400).json({ success: false, message: 'El identificador enviado no es válido' });
  }

  // Clave duplicada: no se nombra el campo ni el índice.
  if (err.code === 11000) {
    return res.status(409).json({ success: false, message: 'Ya existe un registro con esos datos' });
  }

  // JSON mal formado en el body.
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: 'El cuerpo de la solicitud no es un JSON válido' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'La solicitud es demasiado grande' });
  }

  // Conflicto de escritura entre dos transacciones simultáneas (p. ej. doble
  // clic al confirmar una reserva): la que llegó primero ya se aplicó, la otra
  // se abortó sin cambios. No es un error del servidor.
  if (err.hasErrorLabel?.('TransientTransactionError') || err.code === 112) {
    return res.status(409).json({
      success: false,
      message: 'La operación se cruzó con otra al mismo tiempo. Actualizá la pantalla y revisá el estado.',
    });
  }

  const statusCode = Number.isInteger(err.statusCode) && err.statusCode >= 400 ? err.statusCode : 500;
  const mensajePropio = statusCode < 500 || err.publico === true;
  return res.status(statusCode).json({
    success: false,
    message: mensajePropio && err.message ? err.message : MENSAJE_GENERICO,
  });
};

module.exports = { manejarErrores, MENSAJE_GENERICO };
