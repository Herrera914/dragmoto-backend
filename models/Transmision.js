const mongoose = require('mongoose');

// Enlace para ver en vivo (QR): quien lo abre ve los datos de la moto sin
// cuenta y sin poder tocar nada. Dura lo que diga expira_en; el dueño o el
// administrador lo alargan, lo acortan o lo cortan.
const TransmisionSchema = new mongoose.Schema({
    user_id:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    token:        { type: String, required: true, unique: true },   // aleatorio, 128 bits
    creada_en:    { type: Date, default: Date.now },
    expira_en:    { type: Date, required: true },
    terminada_en: { type: Date, default: null },                    // cortada a mano antes de vencer
    creada_por:   { type: String, default: '' }
});
// Los enlaces viejos se borran solos una semana después de vencer
TransmisionSchema.index({ expira_en: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

module.exports = mongoose.model('Transmision', TransmisionSchema);
