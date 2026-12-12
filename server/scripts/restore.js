/**
 * Restaura un backup: npm run restore -- <archivo> --confirmar [--base <nombre>]
 *
 * Sin archivo usa el backup más reciente de server/backups/. Vacía y vuelve a
 * cargar cada colección del backup en la base del MONGO_URI, o en otra base
 * del mismo cluster con --base (útil para probar el backup sin tocar la real).
 * Sin --confirmar solo muestra qué haría.
 */
const path = require('path');
const mongoose = require('mongoose');
const { cargarEnv } = require('../config/env');
const { restaurarBackup, listarBackups, DIR_BACKUPS } = require('../utils/backup');

/** Lee los argumentos: [archivo] [--confirmar] [--base <nombre>], en cualquier orden. */
const leerArgumentos = (args) => {
  const iBase = args.indexOf('--base');
  return {
    confirmar: args.includes('--confirmar'),
    baseDestino: iBase >= 0 ? args[iBase + 1] : null,
    // Sin --base, iBase es -1: no hay que descartar el argumento 0 (el archivo).
    archivoArg: args.find((a, i) => !a.startsWith('--') && (iBase < 0 || i !== iBase + 1)),
  };
};

const { confirmar, baseDestino, archivoArg } = leerArgumentos(process.argv.slice(2));

const main = async () => {
  cargarEnv();
  const archivo = archivoArg
    ? path.resolve(archivoArg)
    : (() => {
      const ultimo = listarBackups().at(-1);
      if (!ultimo) throw new Error('No hay backups en server/backups/. Corré antes npm run backup.');
      return path.join(DIR_BACKUPS, ultimo);
    })();

  if (!require('fs').existsSync(archivo)) throw new Error(`No existe el archivo ${archivo}`);

  await mongoose.connect(process.env.MONGO_URI);
  try {
    const db = baseDestino ? mongoose.connection.useDb(baseDestino).db : mongoose.connection.db;
    console.log(`Backup: ${path.basename(archivo)}  →  base destino: "${db.databaseName}"`);
    if (!confirmar) {
      console.log('⚠️ Esto reemplaza los datos de esa base. Volvé a correrlo con --confirmar para hacerlo.');
      return;
    }
    const r = await restaurarBackup(archivo, { db });
    console.log(`✅ Restaurado en "${r.base}" (origen "${r.origen}"): ${r.colecciones} colecciones, ${r.documentos} documentos.`);
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main !== module) {
  module.exports = { leerArgumentos };
  return;
}

main().catch((error) => {
  console.error('❌ No se pudo restaurar:', error.message);
  process.exit(1);
});
