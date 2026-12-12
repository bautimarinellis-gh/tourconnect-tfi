const crypto = require('crypto');
const Usuario = require('../models/Usuario');
const { enviarEmail } = require('../services/mailer');
const { resolverContextoPersona, enriquecerUsuario } = require('../utils/personaContext');
const { resolverPermisosEfectivos } = require('../utils/permisos');
const { registrarAuditoria } = require('../services/auditService');
const { COOKIE, iniciarSesion, cerrarCookie, revocarToken } = require('../utils/sesion');
const { hashTokenEnlace } = require('../utils/invitacion');
const { validarPassword } = require('../utils/politicaPassword');

// ---------------------
// Helpers
// ---------------------

// Recuperación de contraseña por código de verificación
const RESET_CODE_TTL_MS = 15 * 60 * 1000; // 15 minutos
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // ventana para setear la nueva contraseña
const MAX_INTENTOS_CODIGO = 5;

// Bloqueo suave por cuenta. Holgado a propósito: frena a quien prueba
// contraseñas desde varias IPs sin dejar afuera a alguien que se equivoca.
const enteroPositivo = (valor, porDefecto) => {
  const n = Number.parseInt(valor, 10);
  return Number.isInteger(n) && n > 0 ? n : porDefecto;
};
const maxLoginFallidos = () => enteroPositivo(process.env.LOGIN_MAX_FALLIDOS, 10);
const bloqueoLoginMs = () => enteroPositivo(process.env.LOGIN_BLOQUEO_MINUTOS, 10) * 60 * 1000;

/** Suma un login fallido; al llegar al máximo bloquea la cuenta unos minutos. */
const registrarLoginFallido = async (usuario) => {
  const fallidos = (usuario.login_fallidos ?? 0) + 1;
  const cambios = fallidos >= maxLoginFallidos()
    ? { login_fallidos: 0, bloqueado_hasta: new Date(Date.now() + bloqueoLoginMs()) }
    : { login_fallidos: fallidos };
  await Usuario.updateOne({ _id: usuario._id }, { $set: cambios });
};

/** Campo trampa: invisible para una persona, los bots que llenan todo lo completan. */
const esBot = (body) => typeof body?.sitio_web === 'string' && body.sitio_web.trim() !== '';

const hashCodigo = (codigo) =>
  crypto.createHash('sha256').update(String(codigo)).digest('hex');

/**
 * Estos valores van directo a filtros de búsqueda (`findOne({ invite_token })`).
 * Exigir que sean texto impide que un objeto como `{ "$ne": null }` se
 * interprete como operador de Mongo. Es la segunda capa: el middleware
 * sanitizeInput ya los rechaza, pero auth no debe depender solo de eso.
 */
const sonTextos = (...valores) =>
  valores.every((v) => typeof v === 'string' && v.length > 0);

/** Mismo criterio que el schema de Usuario (lowercase + trim). */
const normalizarEmail = (email) => email.trim().toLowerCase();

const respuestaCamposInvalidos = (res) =>
  res.status(400).json({
    success: false,
    message: 'Los datos enviados no tienen un formato válido.',
  });

// ---------------------
// Controllers
// ---------------------

/**
 * POST /api/v1/auth/login
 * Autentica un usuario con email y password.
 */
const login = async (req, res, next) => {
  try {
    const { password } = req.body;

    if (!req.body.email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email y contraseña son obligatorios.',
      });
    }

    if (esBot(req.body)) {
      return res.status(401).json({ success: false, message: 'Credenciales inválidas.' });
    }

    if (!sonTextos(req.body.email, password)) return respuestaCamposInvalidos(res);
    const email = normalizarEmail(req.body.email);

    // Buscar usuario con password_hash incluido
    const usuario = await Usuario.findOne({ email }).select('+password_hash +login_fallidos +bloqueado_hasta');

    if (!usuario) {
      await registrarAuditoria({
        req,
        accion: 'LOGIN_FALLIDO',
        usuario_id: null,
        mayorista_id: null,
        resultado: 'fallido',
        detalle: { email_intentado: email, motivo: 'email_no_encontrado' },
      });
      return res.status(401).json({
        success: false,
        message: 'Credenciales inválidas.',
      });
    }

    // Cuenta bloqueada por intentos fallidos: espera unos minutos y se libera sola.
    if (usuario.bloqueado_hasta && usuario.bloqueado_hasta > new Date()) {
      const minutos = Math.max(1, Math.ceil((usuario.bloqueado_hasta - Date.now()) / 60000));
      await registrarAuditoria({
        req,
        accion: 'LOGIN_FALLIDO',
        usuario_id: usuario._id,
        mayorista_id: null,
        resultado: 'fallido',
        detalle: { email_intentado: email, motivo: 'cuenta_bloqueada_temporalmente' },
      });
      return res.status(429).json({
        success: false,
        message: `Demasiados intentos fallidos. Probá de nuevo en ${minutos} minuto${minutos === 1 ? '' : 's'}.`,
      });
    }

    // Verificar contraseña
    if (!usuario.password_hash) {
      await registrarAuditoria({
        req,
        accion: 'LOGIN_FALLIDO',
        usuario_id: usuario._id,
        mayorista_id: null,
        resultado: 'fallido',
        detalle: { email_intentado: email, motivo: 'sin_password_configurado' },
      });
      return res.status(401).json({
        success: false,
        message: 'Credenciales inválidas.',
      });
    }

    const passwordValido = await usuario.compararPassword(password);

    if (!passwordValido) {
      await registrarLoginFallido(usuario);
      await registrarAuditoria({
        req,
        accion: 'LOGIN_FALLIDO',
        usuario_id: usuario._id,
        mayorista_id: null,
        resultado: 'fallido',
        detalle: { email_intentado: email, motivo: 'credenciales_invalidas' },
      });
      return res.status(401).json({
        success: false,
        message: 'Credenciales inválidas.',
      });
    }

    // Contraseña correcta: se limpia el contador de intentos fallidos.
    if (usuario.login_fallidos || usuario.bloqueado_hasta) {
      await Usuario.updateOne({ _id: usuario._id }, { $set: { login_fallidos: 0 }, $unset: { bloqueado_hasta: 1 } });
    }

    // Verificar que la cuenta de usuario esté activa. Acá ya tiene contraseña,
    // así que no es una invitación pendiente (esas no pasan del chequeo de
    // password_hash): la cuenta se desactivó a propósito.
    if (!usuario.activo) {
      await registrarAuditoria({
        req,
        accion: 'LOGIN_FALLIDO',
        usuario_id: usuario._id,
        mayorista_id: null,
        resultado: 'fallido',
        detalle: { email_intentado: email, motivo: 'cuenta_inactiva' },
      });
      return res.status(403).json({
        success: false,
        message: 'Tu cuenta fue desactivada. Contactá a un administrador.',
      });
    }

    const contexto = await resolverContextoPersona(usuario);

    if (usuario.rol === 'mayorista') {
      if (!contexto.persona) {
        await registrarAuditoria({
          req,
          accion: 'LOGIN_FALLIDO',
          usuario_id: usuario._id,
          mayorista_id: null,
          resultado: 'fallido',
          detalle: { email_intentado: email, motivo: 'perfil_mayorista_no_encontrado' },
        });
        return res.status(403).json({
          success: false,
          message: 'No se encontró el perfil de mayorista asociado.',
        });
      }
      if (contexto.persona.activo !== true) {
        await registrarAuditoria({
          req,
          accion: 'LOGIN_FALLIDO',
          usuario_id: usuario._id,
          mayorista_id: contexto.mayorista_id ?? null,
          resultado: 'fallido',
          detalle: { email_intentado: email, motivo: 'mayorista_desactivado' },
        });
        return res.status(403).json({
          success: false,
          message: 'El mayorista está desactivado. Contactá al administrador.',
        });
      }
    } else if (usuario.rol === 'agencia') {
      if (!contexto.persona) {
        await registrarAuditoria({
          req,
          accion: 'LOGIN_FALLIDO',
          usuario_id: usuario._id,
          mayorista_id: contexto.mayorista_id ?? null,
          resultado: 'fallido',
          detalle: { email_intentado: email, motivo: 'perfil_agencia_no_encontrado' },
        });
        return res.status(403).json({
          success: false,
          message: 'No se encontró el perfil de agencia asociado.',
        });
      }
      if (contexto.persona.activo !== true) {
        await registrarAuditoria({
          req,
          accion: 'LOGIN_FALLIDO',
          usuario_id: usuario._id,
          mayorista_id: contexto.mayorista_id ?? null,
          agencia_id: contexto.agencia_id ?? null,
          resultado: 'fallido',
          detalle: { email_intentado: email, motivo: 'agencia_desactivada' },
        });
        return res.status(403).json({
          success: false,
          message: 'La agencia está desactivada. Contactá al administrador.',
        });
      }
    }

    registrarAuditoria({
      req,
      accion: 'LOGIN_EXITOSO',
      usuario_id: usuario._id,
      mayorista_id: contexto.mayorista_id ?? null,
      agencia_id: contexto.agencia_id ?? null,
      detalle: { rol: usuario.rol },
    });

    iniciarSesion(res, usuario, contexto);

    // Los permisos se resuelven acá solo para la respuesta: no viajan en el
    // JWT, así que revocarlos surte efecto en la request siguiente.
    await usuario.populate([
      { path: 'rol_id', populate: { path: 'permisos' } },
      { path: 'permisos_individuales' },
    ]);
    const permisos = await resolverPermisosEfectivos(usuario);

    res.json({
      success: true,
      data: {
        usuario: enriquecerUsuario(usuario, contexto, permisos),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/auth/set-password
 * Configura la contraseña usando el invite_token.
 */
const setPassword = async (req, res, next) => {
  try {
    const { invite_token, password } = req.body;

    if (!invite_token || !password) {
      return res.status(400).json({
        success: false,
        message: 'Token de invitación y contraseña son obligatorios.',
      });
    }

    if (!sonTextos(invite_token, password)) return respuestaCamposInvalidos(res);

    const errorPassword = validarPassword(password);
    if (errorPassword) {
      return res.status(400).json({ success: false, message: errorPassword });
    }

    // Buscar usuario por el hash del token (en la base no se guarda en claro)
    const usuario = await Usuario.findOne({ invite_token: hashTokenEnlace(invite_token) }).select(
      '+invite_token +invite_token_expires'
    );

    if (!usuario) {
      return res.status(400).json({
        success: false,
        message: 'Token de invitación inválido.',
      });
    }

    // Verificar que el token no haya expirado
    if (usuario.invite_token_expires && usuario.invite_token_expires < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'El token de invitación ha expirado.',
      });
    }

    // Hashear la password y activar la cuenta
    usuario.password_hash = await Usuario.hashPassword(password);
    usuario.activo = true;
    usuario.invite_token = undefined;
    usuario.invite_token_expires = undefined;
    await usuario.save();

    // Activar una cuenta es definir su primera contraseña: tiene que quedar
    // rastro de cuándo y desde dónde se hizo.
    registrarAuditoria({
      req,
      accion: 'USUARIO_ACTIVADO',
      usuario_id: usuario._id,
      mayorista_id: usuario.mayorista_id ?? null,
      entidad_afectada: 'Usuario',
      entidad_id: usuario._id,
    });

    res.json({
      success: true,
      data: {
        message: 'Contraseña configurada correctamente. Ya podés iniciar sesión.',
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/auth/forgot-password
 * Genera un token de reset y envía email.
 */
const forgotPassword = async (req, res, next) => {
  try {
    if (!req.body.email) {
      return res.status(400).json({
        success: false,
        message: 'El email es obligatorio.',
      });
    }

    if (!sonTextos(req.body.email)) return respuestaCamposInvalidos(res);
    const email = normalizarEmail(req.body.email);

    const respuestaGenerica = () => res.json({
      success: true,
      data: {
        message: 'Si el email existe, recibirás un código para restablecer tu contraseña.',
      },
    });

    if (esBot(req.body)) return respuestaGenerica();

    const usuario = await Usuario.findOne({ email }).select('+reset_code_expires +reset_code_attempts');

    // Si el código vigente ya agotó sus intentos, no se emite otro hasta que
    // venza: pedir un código nuevo no reinicia el contador. Así son como mucho
    // 5 intentos por cuenta cada 15 minutos.
    const codigoVigente = Boolean(usuario?.reset_code_expires && usuario.reset_code_expires > new Date());
    if (usuario && codigoVigente && (usuario.reset_code_attempts ?? 0) >= MAX_INTENTOS_CODIGO) {
      return respuestaGenerica();
    }

    if (!usuario) {
      // Por seguridad, no revelar si el email existe
      return res.json({
        success: true,
        data: {
          message: 'Si el email existe, recibirás un código para restablecer tu contraseña.',
        },
      });
    }

    // Generar código de verificación de 6 dígitos.
    // Se guarda solo el hash: si alguien lee la base, no puede usar el código.
    const codigo = crypto.randomInt(100000, 1000000).toString();
    usuario.reset_code_hash = hashCodigo(codigo);
    usuario.reset_code_expires = new Date(Date.now() + RESET_CODE_TTL_MS);
    if (!codigoVigente) usuario.reset_code_attempts = 0;
    // Invalidar cualquier token de reset previo
    usuario.reset_token = undefined;
    usuario.reset_token_expires = undefined;
    await usuario.save();

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #2563eb;">Restablecer contraseña</h2>
        <p>Recibimos una solicitud para restablecer tu contraseña en TourConnect.</p>
        <p>Ingresá el siguiente código de verificación en la pantalla de recuperación:</p>
        <p style="font-size: 32px; font-weight: bold; letter-spacing: 8px;
                  text-align: center; padding: 16px; background-color: #f3f4f6;
                  border-radius: 6px; color: #111827;">
          ${codigo}
        </p>
        <p style="color: #6b7280; font-size: 14px;">
          Este código expira en 15 minutos. Si no solicitaste este cambio, ignorá este email.
        </p>
        <hr style="border: none; border-top: 1px solid #e5e7eb;" />
        <p style="color: #9ca3af; font-size: 12px;">TourConnect — Gestión de reservas turísticas</p>
      </div>
    `;

    try {
      await enviarEmail({
        para: usuario.email,
        asunto: 'TourConnect — Código para restablecer contraseña',
        html,
      });
    } catch (emailError) {
      console.error('Error enviando email de reset:', emailError.message);
      // No fallar la request si el email no se pudo enviar
    }

    res.json({
      success: true,
      data: {
        message: 'Si el email existe, recibirás un código para restablecer tu contraseña.',
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/auth/verify-reset-code
 * Verifica el código de 6 dígitos y lo canjea por un reset_token de un solo uso.
 * La respuesta es genérica ante email inexistente, código incorrecto o expirado,
 * para no dar información a un atacante.
 */
const verifyResetCode = async (req, res, next) => {
  try {
    const { codigo } = req.body;

    if (!req.body.email || !codigo) {
      return res.status(400).json({
        success: false,
        message: 'Email y código son obligatorios.',
      });
    }

    if (!sonTextos(req.body.email, codigo)) return respuestaCamposInvalidos(res);
    const email = normalizarEmail(req.body.email);

    const respuestaInvalida = () =>
      res.status(400).json({
        success: false,
        message: 'Código inválido o expirado.',
      });

    const usuario = await Usuario.findOne({ email }).select(
      '+reset_code_hash +reset_code_expires +reset_code_attempts'
    );

    if (!usuario || !usuario.reset_code_hash) {
      return respuestaInvalida();
    }

    if (usuario.reset_code_expires && usuario.reset_code_expires < new Date()) {
      return respuestaInvalida();
    }

    // Con 6 dígitos el código es fuerza-brutable: cortar tras N intentos
    if (usuario.reset_code_attempts >= MAX_INTENTOS_CODIGO) {
      return respuestaInvalida();
    }

    if (hashCodigo(codigo) !== usuario.reset_code_hash) {
      usuario.reset_code_attempts += 1;
      await usuario.save();
      return respuestaInvalida();
    }

    // Código correcto: se consume y se canjea por un token aleatorio de un solo uso
    const resetToken = crypto.randomBytes(32).toString('hex');
    usuario.reset_code_hash = undefined;
    usuario.reset_code_expires = undefined;
    usuario.reset_code_attempts = 0;
    usuario.reset_token = hashTokenEnlace(resetToken);
    usuario.reset_token_expires = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    await usuario.save();

    res.json({
      success: true,
      data: { reset_token: resetToken },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/auth/reset-password
 * Restablece la contraseña usando el reset_token.
 */
const resetPassword = async (req, res, next) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({
        success: false,
        message: 'Token y contraseña son obligatorios.',
      });
    }

    if (!sonTextos(token, password)) return respuestaCamposInvalidos(res);

    const errorPassword = validarPassword(password);
    if (errorPassword) {
      return res.status(400).json({ success: false, message: errorPassword });
    }

    // Buscar usuario por el hash del token (en la base no se guarda en claro)
    const usuario = await Usuario.findOne({ reset_token: hashTokenEnlace(token) }).select(
      '+reset_token +reset_token_expires'
    );

    if (!usuario) {
      return res.status(400).json({
        success: false,
        message: 'Token de reset inválido.',
      });
    }

    // Verificar que el token no haya expirado
    if (usuario.reset_token_expires && usuario.reset_token_expires < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'El token de reset ha expirado.',
      });
    }

    // Hashear la nueva password
    usuario.password_hash = await Usuario.hashPassword(password);
    usuario.reset_token = undefined;
    usuario.reset_token_expires = undefined;
    // Restablecer la clave también libera un bloqueo por intentos fallidos.
    usuario.login_fallidos = 0;
    usuario.bloqueado_hasta = undefined;
    await usuario.save();

    registrarAuditoria({
      req,
      accion: 'RESET_PASSWORD',
      usuario_id: usuario._id,
      mayorista_id: null,
      entidad_afectada: 'Usuario',
      entidad_id: usuario._id,
    });

    res.json({
      success: true,
      data: {
        message: 'Contraseña restablecida correctamente.',
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/auth/me
 * Devuelve datos del usuario autenticado.
 */
const me = async (req, res, next) => {
  try {
    const usuario = await Usuario.findById(req.usuario.id);

    if (!usuario) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado.',
      });
    }

    const contexto = await resolverContextoPersona(usuario);

    res.json({
      success: true,
      // req.permisos ya viene resuelto por authMiddleware contra la base.
      data: { usuario: enriquecerUsuario(usuario, contexto, req.permisos) },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/v1/auth/change-password
 * Cambia la contraseña del usuario autenticado, verificando la actual.
 */
const changePassword = async (req, res, next) => {
  try {
    const { password_actual, password_nueva } = req.body;

    if (!password_actual || !password_nueva) {
      return res.status(400).json({
        success: false,
        message: 'La contraseña actual y la nueva son obligatorias.',
      });
    }

    if (!sonTextos(password_actual, password_nueva)) return respuestaCamposInvalidos(res);

    const errorPassword = validarPassword(password_nueva);
    if (errorPassword) {
      return res.status(400).json({ success: false, message: errorPassword });
    }

    const usuario = await Usuario.findById(req.usuario.id).select('+password_hash');
    if (!usuario) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado.',
      });
    }

    const passwordValido = await usuario.compararPassword(password_actual);
    if (!passwordValido) {
      return res.status(401).json({
        success: false,
        message: 'La contraseña actual es incorrecta.',
      });
    }

    usuario.password_hash = await Usuario.hashPassword(password_nueva);
    // Al guardar sube sesion_version: se cierran las sesiones de los demás
    // dispositivos. La actual se renueva para no desloguear a quien cambió
    // la contraseña.
    await usuario.save();
    iniciarSesion(res, usuario, {
      mayorista_id: req.usuario.mayorista_id,
      agencia_id: req.usuario.agencia_id,
    });

    registrarAuditoria({
      req,
      accion: 'CAMBIO_PASSWORD',
      usuario_id: usuario._id,
      mayorista_id: req.usuario.mayorista_id ?? null,
      agencia_id: req.usuario.agencia_id ?? null,
      entidad_afectada: 'Usuario',
      entidad_id: usuario._id,
    });

    res.json({
      success: true,
      data: { message: 'Contraseña actualizada correctamente.' },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/auth/logout
 * Invalida el token actual.
 */
const logout = async (req, res, next) => {
  try {
    const token = req.cookies?.[COOKIE];
    if (token) {
      await revocarToken(token);
    }
  } catch (error) {
    return next(error);
  }

  registrarAuditoria({ req, accion: 'LOGOUT' });

  cerrarCookie(res);

  res.json({
    success: true,
    data: {
      message: 'Sesión cerrada correctamente.',
    },
  });
};

module.exports = {
  login,
  setPassword,
  forgotPassword,
  verifyResetCode,
  resetPassword,
  me,
  changePassword,
  logout,
};
