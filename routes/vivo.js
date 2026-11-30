const express = require('express');
const router  = express.Router();
const v = require('../controllers/vivoController');
const { requireAuth } = require('../middleware/auth');

// Pública: quien escanea el QR no tiene cuenta
router.get('/publico/:token', v.consultaPublica);

// El resto es del dueño de la transmisión
router.use(requireAuth);
router.get('/',     v.miEnlace);
router.post('/',    v.crear);
router.patch('/',   v.cambiarTiempo);
router.delete('/',  v.cortar);

module.exports = router;
