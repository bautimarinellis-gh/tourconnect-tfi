/**
 * Plazo de los links que se mandan por email para que un usuario defina su
 * contraseña: la invitación inicial y el reseteo forzado por un administrador.
 *
 * Se configura con INVITE_TOKEN_EXPIRES_HOURS (por defecto 48). Lo usan los
 * controllers que generan el token y el texto del email, así el plazo que
 * se aplica y el que se le informa al usuario no pueden quedar distintos.
 */

const crypto = require('crypto');

const HORAS_POR_DEFECTO = 48;

const horasInvitacion = () => {
  const horas = Number(process.env.INVITE_TOKEN_EXPIRES_HOURS);
  return Number.isFinite(horas) && horas > 0 ? horas : HORAS_POR_DEFECTO;
};

/** Fecha de vencimiento de un link emitido ahora. */
const vencimientoInvitacion = () => new Date(Date.now() + horasInvitacion() * 60 * 60 * 1000);

/**
 * Los tokens de los links (invitación y reseteo de clave) se guardan
 * hasheados con SHA-256, igual que el código de 6 dígitos: el link del mail
 * lleva el token en claro, pero en la base queda solo el hash. Si alguien
 * leyera la base, no podría usar una invitación o un reseteo pendiente para
 * tomar la cuenta. Alcanza con SHA-256 (sin sal ni bcrypt) porque el token es
 * aleatorio de 256 bits: no hay diccionario posible.
 */
const hashTokenEnlace = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

module.exports = { horasInvitacion, vencimientoInvitacion, hashTokenEnlace };
