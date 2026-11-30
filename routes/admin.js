const express = require('express');
const router  = express.Router();
const { resumen, usuarios, actualizar, eliminar, actividad, restablecerClave } = require('../controllers/adminController');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const appVersion = require('../controllers/appVersionController');
const vivo = require('../controllers/vivoController');

// Panel de administración: solo cuentas con rol admin
router.use(requireAuth, requireAdmin);

router.get('/resumen',          resumen);
router.get('/usuarios',         usuarios);
router.patch('/usuarios/:id',   actualizar);
router.delete('/usuarios/:id',  eliminar);
router.post('/usuarios/:id/clave', restablecerClave);
router.get('/actividad',        actividad);
router.get('/app-version',      appVersion.obtener);
router.put('/app-version',      appVersion.guardar);
router.get('/vivo',             vivo.adminLista);
router.patch('/vivo/:id',       vivo.adminTiempo);
router.delete('/vivo/:id',      vivo.adminCortar);

module.exports = router;
