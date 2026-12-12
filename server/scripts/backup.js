/**
 * Backup manual de la base: npm run backup (desde server/).
 * Deja un archivo con fecha en server/backups/ y conserva los últimos
 * BACKUP_CONSERVAR (7 por defecto).
 */
const path = require('path');
const mongoose = require('mongoose');
const { cargarEnv } = require('../config/env');
const { crearBackup } = require('../utils/backup');

const main = async () => {
  cargarEnv();
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const r = await crearBackup();
    console.log(`💾 Backup de "${mongoose.connection.db.databaseName}" listo: ${path.relative(process.cwd(), r.archivo)}`);
    console.log(`   ${r.colecciones} colecciones, ${r.documentos} documentos${r.cifrado ? ', cifrado con AES-256-GCM' : ' (sin cifrar: falta BACKUP_CLAVE en el .env)'}.`);
  } finally {
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error('❌ No se pudo hacer el backup:', error.message);
  process.exit(1);
});
