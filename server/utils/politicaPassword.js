/**
 * Política mínima de contraseñas: 8 a 128 caracteres, con al menos una letra y
 * un número. Es deliberadamente simple (fácil de cumplir y de explicar): lo
 * fuerte del esquema está en el hash bcrypt y en los límites de intentos.
 *
 * Devuelve el mensaje de error para el usuario, o null si la contraseña sirve.
 */
const LARGO_MINIMO = 8;
const LARGO_MAXIMO = 128;

const validarPassword = (password) => {
  if (typeof password !== 'string' || password.length < LARGO_MINIMO) {
    return `La contraseña debe tener al menos ${LARGO_MINIMO} caracteres.`;
  }
  if (password.length > LARGO_MAXIMO) {
    return `La contraseña no puede superar los ${LARGO_MAXIMO} caracteres.`;
  }
  if (!/\p{L}/u.test(password) || !/\d/.test(password)) {
    return 'La contraseña debe combinar letras y números.';
  }
  return null;
};

module.exports = { validarPassword, LARGO_MINIMO, LARGO_MAXIMO };
