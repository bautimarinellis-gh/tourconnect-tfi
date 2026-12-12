const express = require('express');
const router = express.Router();

const auth = require('../middlewares/authMiddleware');
const role = require('../middlewares/roleMiddleware');

const {
  getMayoristas,
  crearMayorista,
  getMayoristaById,
  updateMayorista,
  deleteMayorista,
  reactivarMayorista,
  verificarDesactivacionMayorista,
  getHistorialMayorista,
  reenviarInvitacionMayorista,
  getGlobalStats,
} = require('../controllers/adminController');
const respaldos = require('../controllers/respaldoController');

// Todas las rutas en este archivo requieren autenticación y rol 'admin'
router.use(auth, role('admin'));

// Estadísticas globales (poner antes de /:id para evitar choques)
router.get('/stats', getGlobalStats);

// CRUD de Mayoristas
router.route('/mayoristas')
  .get(getMayoristas)
  .post(crearMayorista);

router.post('/mayoristas/:id/reenviar-invitacion', reenviarInvitacionMayorista);
router.patch('/mayoristas/:id/reactivar', reactivarMayorista);
router.get('/mayoristas/:id/verificar-desactivacion', verificarDesactivacionMayorista);
router.get('/mayoristas/:id/historial', getHistorialMayorista);

// Respaldos de la base (cifrados: el admin los gestiona pero no ve su contenido)
router.route('/respaldos')
  .get(respaldos.listar)
  .post(respaldos.crear);
router.get('/respaldos/:nombre/descargar', respaldos.descargar);
router.post('/respaldos/:nombre/restaurar', respaldos.restaurar);

router.route('/mayoristas/:id')
  .get(getMayoristaById)
  .put(updateMayorista)
  .delete(deleteMayorista);

module.exports = router;
