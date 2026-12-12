/**
 * Servicio de Gemini para el Asistente Inteligente.
 *
 * Es una capa OPCIONAL: el asistente funciona completo sin ella, con el
 * clasificador determinístico y los resúmenes armados por el sistema. Si no hay
 * API key, si se agota la cuota gratuita o si Gemini falla o tarda, el
 * controller cae al modo básico y el usuario igual recibe su respuesta.
 *
 * La key vive solo en el servidor (GEMINI_API_KEY en el .env) y nunca viaja al
 * frontend.
 *
 * Disyuntor: después de un error no se reintenta en cada pregunta (cada intento
 * fallido le costaría al usuario la espera del timeout). Se pausa la IA un
 * tiempo según el error, y mientras tanto el asistente responde en modo básico.
 *
 * Tope de gasto propio: además de la cuota de Google, hay un máximo diario de
 * preguntas con IA por mayorista (GEMINI_CUOTA_DIARIA, 100 por defecto) y otro
 * para todo el sistema (GEMINI_CUOTA_DIARIA_GLOBAL, 500). Al llegar al tope el
 * asistente no se corta: sigue respondiendo en modo básico hasta la medianoche
 * (hora argentina). Así una cuenta paga nunca puede dispararse por un abuso.
 */

const { GoogleGenAI } = require('@google/genai');

const MODELO_DEFAULT = 'gemini-3.5-flash-lite';
const TIMEOUT_DEFAULT_MS = 10000;

// Pausas del disyuntor según el tipo de error
const PAUSA_LIMITE_POR_MINUTO_MS = 60 * 1000;
const PAUSA_KEY_INVALIDA_MS = 10 * 60 * 1000;
// Un pico de demanda (503) suele durar segundos: la pausa es corta para que
// el asistente vuelva a usar la IA enseguida.
const PAUSA_ERROR_TEMPORAL_MS = 20 * 1000;
const ESPERA_REINTENTO_MS = 700;
// Modelo alternativo si el principal está saturado ("ninguno" lo desactiva).
const MODELO_RESPALDO_DEFAULT = 'gemini-flash-lite-latest';

const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
const modelo = process.env.GEMINI_MODEL?.trim() || MODELO_DEFAULT;
const timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS) || TIMEOUT_DEFAULT_MS;
const modeloRespaldo = (() => {
  const valor = process.env.GEMINI_MODELO_RESPALDO?.trim() || MODELO_RESPALDO_DEFAULT;
  return valor === 'ninguno' || valor === modelo ? null : valor;
})();

/** Errores pasajeros del lado de Google: saturación (503), error interno o timeout. */
function esErrorPasajero(error) {
  const status = error?.status ?? error?.statusCode;
  const mensaje = `${error?.message || ''} ${typeof error?.body === 'string' ? error.body : ''}`;
  if ([500, 502, 503, 504].includes(status)) return true;
  return !status && /timed? ?out|abort|UNAVAILABLE|overloaded|high demand|ECONNRESET|fetch failed/i.test(mensaje);
}

/** 429 del límite por minuto (no el diario): otro modelo tiene su propio cupo. */
function esLimitePorMinuto(error) {
  const status = error?.status ?? error?.statusCode;
  const mensaje = `${error?.message || ''} ${typeof error?.body === 'string' ? error.body : ''}`;
  return (status === 429 || /RESOURCE_EXHAUSTED/i.test(mensaje)) && !/per ?day|daily/i.test(mensaje);
}

const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

// Uso diario de la IA (en memoria: se reinicia con el servidor y a la medianoche)
const uso = { dia: null, global: 0, porMayorista: new Map() };

const enteroPositivo = (valor, porDefecto) => {
  const n = Number.parseInt(valor, 10);
  return Number.isInteger(n) && n > 0 ? n : porDefecto;
};
const cuotaPorMayorista = () => enteroPositivo(process.env.GEMINI_CUOTA_DIARIA, 100);
const cuotaGlobal = () => enteroPositivo(process.env.GEMINI_CUOTA_DIARIA_GLOBAL, 500);

const diaArgentina = (now = new Date()) =>
  now.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

function renovarDia() {
  const hoy = diaArgentina();
  if (uso.dia !== hoy) {
    uso.dia = hoy;
    uso.global = 0;
    uso.porMayorista.clear();
  }
}

/** ¿Se llegó al tope diario? Devuelve 'global', 'mayorista' o null. */
function cuotaAgotada(mayoristaId) {
  renovarDia();
  if (uso.global >= cuotaGlobal()) return 'global';
  if (mayoristaId && (uso.porMayorista.get(String(mayoristaId)) ?? 0) >= cuotaPorMayorista()) return 'mayorista';
  return null;
}

/** Cuenta una pregunta respondida con IA (cada una usa hasta 2 llamadas a Gemini). */
function registrarUso(mayoristaId) {
  renovarDia();
  uso.global += 1;
  if (mayoristaId) {
    const clave = String(mayoristaId);
    uso.porMayorista.set(clave, (uso.porMayorista.get(clave) ?? 0) + 1);
  }
}

// Estado del disyuntor (en memoria: se reinicia con el servidor)
const disyuntor = {
  pausadoHasta: 0,
  motivo: null,   // 'sin_cuota' | 'key_invalida' | 'error'
  detalle: null,
};

/**
 * Milisegundos que faltan para la próxima medianoche de la hora del Pacífico,
 * que es cuando Google reinicia la cuota diaria. Se calcula con Intl para
 * respetar el horario de verano de California.
 */
function msHastaReinicioCuota(now = new Date()) {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    }).formatToParts(now).map((p) => [p.type, Number(p.value)])
  );
  const transcurrido = ((partes.hour * 60 + partes.minute) * 60 + partes.second) * 1000;
  return 24 * 60 * 60 * 1000 - transcurrido;
}

/** Hora argentina (HH:MM) de un instante, para los mensajes al usuario. */
function horaAR(ms) {
  return new Date(ms).toLocaleTimeString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit',
  });
}

/** Pausa la IA según el error recibido. */
function registrarFallo(error) {
  const status = error?.status ?? error?.statusCode;
  // El SDK deja el detalle del error de Google en `body` (por ejemplo
  // "API_KEY_INVALID" o el quotaId "...PerDay..." de un 429), no en el mensaje.
  const mensaje = `${error?.message || ''} ${typeof error?.body === 'string' ? error.body : ''}`;

  if (status === 429 || /RESOURCE_EXHAUSTED/i.test(mensaje)) {
    // La cuota diaria y el límite por minuto devuelven el mismo 429. Si el
    // mensaje habla de "día", se espera al reinicio; si no, un minuto.
    const esDiaria = /per ?day|daily/i.test(mensaje);
    disyuntor.motivo = 'sin_cuota';
    disyuntor.pausadoHasta = Date.now()
      + (esDiaria ? msHastaReinicioCuota() : PAUSA_LIMITE_POR_MINUTO_MS);
    disyuntor.detalle = esDiaria
      ? `Se agotó la cuota diaria gratuita de Gemini. Se reinicia a las ${horaAR(disyuntor.pausadoHasta)} (hora argentina).`
      : 'Se alcanzó el límite de consultas por minuto de Gemini.';
  } else if ((status === 400 && /API_KEY_INVALID|api key/i.test(mensaje)) || status === 401 || status === 403) {
    disyuntor.motivo = 'key_invalida';
    disyuntor.detalle = 'La API key de Gemini no es válida o no tiene acceso al modelo.';
    disyuntor.pausadoHasta = Date.now() + PAUSA_KEY_INVALIDA_MS;
  } else {
    disyuntor.motivo = 'error';
    disyuntor.detalle = 'Gemini no respondió a tiempo o devolvió un error.';
    disyuntor.pausadoHasta = Date.now() + PAUSA_ERROR_TEMPORAL_MS;
  }
}

/** ¿Se puede intentar usar Gemini ahora mismo (para este mayorista, si se indica)? */
function disponible(mayoristaId = null) {
  return Boolean(ai) && Date.now() >= disyuntor.pausadoHasta && !cuotaAgotada(mayoristaId);
}

/**
 * Estado de la IA para mostrar en el widget.
 * @returns {{ estado: 'activa'|'no_configurada'|'sin_cuota'|'key_invalida'|'error', modelo: string|null, detalle: string|null }}
 */
function estado(mayoristaId = null) {
  if (!ai) {
    return {
      estado: 'no_configurada',
      modelo: null,
      detalle: 'No hay una API key de Gemini configurada: el asistente funciona en modo básico.',
    };
  }
  if (Date.now() < disyuntor.pausadoHasta) {
    return { estado: disyuntor.motivo, modelo, detalle: disyuntor.detalle };
  }
  if (cuotaAgotada(mayoristaId)) {
    return {
      estado: 'sin_cuota',
      modelo,
      detalle: 'Se alcanzó el tope diario de consultas con IA. El asistente sigue respondiendo en modo básico y se renueva a la medianoche.',
    };
  }
  return { estado: 'activa', modelo, detalle: null };
}

/**
 * Llama a Gemini pidiendo un JSON que cumpla `schema` y lo devuelve parseado.
 * Cualquier error (red, timeout, cuota, JSON inválido) alimenta el disyuntor y
 * se relanza para que el llamador caiga al modo básico.
 */
async function generarJSON({ instrucciones, entrada, schema, maxTokens = 512 }) {
  if (!disponible()) {
    throw new Error('Gemini no está disponible.');
  }

  // Intentos: el modelo principal dos veces (si el primer error es pasajero)
  // y después el de respaldo. Solo si fallan todos se pausa la IA.
  const intentos = [modelo, modelo, modeloRespaldo].filter(Boolean);
  let ultimoError;
  for (let i = 0; i < intentos.length; i++) {
    try {
      return await pedirJSON({ modeloUsado: intentos[i], instrucciones, entrada, schema, maxTokens });
    } catch (error) {
      ultimoError = error;
      const reintentable = esErrorPasajero(error) || (esLimitePorMinuto(error) && intentos[i + 1] !== intentos[i]);
      if (!reintentable || i === intentos.length - 1) break;
      // Tras un timeout no se repite el mismo modelo (serían otros 10 s de espera).
      const fueTimeout = /timed? ?out|abort/i.test(error?.message || '');
      if (fueTimeout && intentos[i + 1] === intentos[i]) {
        i++;
        if (i === intentos.length - 1) break;
      }
      console.warn(`[gemini] ${intentos[i]} falló (${error?.status ?? error?.message}); se reintenta con ${intentos[i + 1]}.`);
      if (intentos[i + 1] === intentos[i]) await new Promise((r) => setTimeout(r, ESPERA_REINTENTO_MS));
    }
  }
  // Una respuesta que no es JSON no es culpa del servicio: no pausa la IA.
  if (!/JSON válido|no devolvió contenido/.test(ultimoError?.message || '')) registrarFallo(ultimoError);
  throw ultimoError;
}

async function pedirJSON({ modeloUsado, instrucciones, entrada, schema, maxTokens }) {
  {
    const interaction = await ai.interactions.create(
      {
        model: modeloUsado,
        system_instruction: instrucciones,
        input: entrada,
        // Nada de lo que se manda queda guardado del lado de Google como
        // interacción reutilizable (no hay memoria del lado del proveedor).
        store: false,
        response_format: { type: 'text', mime_type: 'application/json', schema },
        generation_config: { max_output_tokens: maxTokens },
      },
      { timeout: timeoutMs, maxRetries: 0 },
    );

    const texto = interaction.output_text?.trim();
    if (!texto) throw new Error('Gemini no devolvió contenido.');

    try {
      return JSON.parse(texto);
    } catch {
      throw new Error('Gemini devolvió una respuesta que no es JSON válido.');
    }
  }
}

module.exports = { disponible, estado, generarJSON, msHastaReinicioCuota, registrarUso, cuotaAgotada, esErrorPasajero };
