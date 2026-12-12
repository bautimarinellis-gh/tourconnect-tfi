/**
 * Misma política que el servidor (server/utils/politicaPassword.js):
 * 8 a 128 caracteres, con al menos una letra y un número. El servidor es el
 * que decide; esto solo avisa antes de enviar.
 */
export const validarPassword = (password) => {
  if (typeof password !== 'string' || password.length < 8) {
    return 'La contraseña debe tener al menos 8 caracteres.';
  }
  if (password.length > 128) return 'La contraseña no puede superar los 128 caracteres.';
  if (!/\p{L}/u.test(password) || !/\d/.test(password)) {
    return 'La contraseña debe combinar letras y números.';
  }
  return null;
};

export const AYUDA_PASSWORD = 'Mínimo 8 caracteres, con letras y números';
