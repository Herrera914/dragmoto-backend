const mongoose    = require('mongoose');
const Transmision = require('../models/Transmision');
const User        = require('../models/User');
const cuentas     = require('../lib/cuentas');
const { nuevoToken, publico, vigente, MIN_DURACION, MAX_ADELANTE, DURACION_BASE } = require('../lib/vivo');

const dbLista = () => mongoose.connection.readyState === 1;
const sinBase = (res) => res.status(503).json({ message: 'La base de datos no está disponible' });
const esId = (id) => mongoose.Types.ObjectId.isValid(id) && /^[0-9a-f]{24}$/i.test(id);
const vivoDe = (req) => req.app.get('vivo');

const activoDe = (userId) =>
    Transmision.findOne({ user_id: userId, terminada_en: null, expira_en: { $gt: new Date() } }).sort({ creada_en: -1 });

const minutosValidos = (m) => Number.isInteger(m) && m !== 0 && Math.abs(m) <= 24 * 60;

/**
 * Suma o resta minutos a un enlace. Si queda en el pasado (o con menos de un
 * minuto), se corta. Nunca más de 24 h desde ahora.
 */
async function ajustar(req, t, minutos) {
    const ahora = Date.now();
    let nueva = new Date(t.expira_en).getTime() + minutos * 60 * 1000;
    nueva = Math.min(nueva, ahora + MAX_ADELANTE);
    if (nueva - ahora < MIN_DURACION) {
        t.terminada_en = new Date();
    } else {
        t.expira_en = new Date(nueva);
    }
    await t.save();
    vivoDe(req)?.cambiado(t);
    return t;
}

const respuesta = (req, t) => (t && vigente(t) ? publico(t, vivoDe(req)?.espectadores(t._id.toString())) : null);

// ── Dueño ──────────────────────────────────────────────────────────

// GET /api/vivo — el enlace vigente de mi cuenta (o null)
const miEnlace = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    try {
        res.json({ enlace: respuesta(req, await activoDe(req.user.id)) });
    } catch (e) {
        console.error('❌ vivo/mio:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

// POST /api/vivo { nuevo? } — crea el enlace (1 hora). Si ya hay uno vigente lo
// devuelve; con nuevo: true lo corta y crea otro (el QR anterior deja de servir).
const crear = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    try {
        const actual = await activoDe(req.user.id);
        if (actual && !(req.body && req.body.nuevo === true)) return res.json({ enlace: respuesta(req, actual) });
        if (actual) {
            actual.terminada_en = new Date();
            await actual.save();
            vivoDe(req)?.cortar(actual._id.toString(), 'cortada');
        }
        const t = await Transmision.create({
            user_id: req.user.id,
            token: nuevoToken(),
            expira_en: new Date(Date.now() + DURACION_BASE),
            creada_por: req.user.email || ''
        });
        cuentas.anotar('en vivo', { actor: req.user.email, objetivo: req.user.email, detalle: 'creó un enlace para ver en vivo (1 h)' });
        res.status(201).json({ enlace: respuesta(req, t) });
    } catch (e) {
        console.error('❌ vivo/crear:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

// PATCH /api/vivo { minutos } — más o menos tiempo (negativo = menos)
const cambiarTiempo = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    const minutos = req.body && req.body.minutos;
    if (!minutosValidos(minutos)) return res.status(400).json({ message: 'Minutos inválidos' });
    try {
        const t = await activoDe(req.user.id);
        if (!t) return res.status(404).json({ message: 'No tienes una transmisión activa' });
        await ajustar(req, t, minutos);
        res.json({ enlace: respuesta(req, t) });
    } catch (e) {
        console.error('❌ vivo/tiempo:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

// DELETE /api/vivo — corta la transmisión: quienes miran se desconectan al momento
const cortar = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    try {
        const t = await activoDe(req.user.id);
        if (t) {
            t.terminada_en = new Date();
            await t.save();
            vivoDe(req)?.cortar(t._id.toString(), 'cortada');
        }
        res.json({ enlace: null });
    } catch (e) {
        console.error('❌ vivo/cortar:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

// ── Público (sin sesión) ───────────────────────────────────────────

// GET /api/vivo/publico/:token — ¿sigue vigente? (para que la página avise sin conectarse)
const consultaPublica = async (req, res) => {
    const vivo = vivoDe(req);
    if (!vivo) return sinBase(res);
    try {
        const r = await vivo.autorizar(req.params.token);
        if (!r.enlace) return res.status(r.code === 'sin_base' ? 503 : 404).json({ code: r.code, message: r.message });
        res.json({ activo: true, piloto: r.piloto, expira_en: r.enlace.expira_en });
    } catch (e) {
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

// ── Administrador ──────────────────────────────────────────────────

// GET /api/admin/vivo — todas las transmisiones activas
const adminLista = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    try {
        const ts = await Transmision.find({ terminada_en: null, expira_en: { $gt: new Date() } }).sort({ expira_en: 1 }).lean();
        const users = await User.find({ _id: { $in: ts.map(t => t.user_id) } }).select('email name').lean();
        const porId = new Map(users.map(u => [u._id.toString(), u]));
        res.json(ts.map(t => {
            const u = porId.get(t.user_id.toString());
            const p = publico(t, vivoDe(req)?.espectadores(t._id.toString()));
            delete p.token; delete p.url;   // el admin controla el tiempo; el enlace es del dueño
            return { ...p, usuario: { id: t.user_id.toString(), email: u ? u.email : '', name: u ? u.name || '' : '' } };
        }));
    } catch (e) {
        console.error('❌ admin/vivo:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

async function enlaceParaAdmin(req, res) {
    if (!esId(req.params.id)) { res.status(404).json({ message: 'Transmisión no encontrada' }); return null; }
    const t = await Transmision.findById(req.params.id);
    if (!t || !vigente(t)) { res.status(404).json({ message: 'Esa transmisión ya terminó' }); return null; }
    return t;
}

async function correoDe(userId) {
    const u = await User.findById(userId).select('email').lean();
    return u ? u.email : '';
}

// PATCH /api/admin/vivo/:id { minutos }
const adminTiempo = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    const minutos = req.body && req.body.minutos;
    if (!minutosValidos(minutos)) return res.status(400).json({ message: 'Minutos inválidos' });
    try {
        const t = await enlaceParaAdmin(req, res);
        if (!t) return;
        await ajustar(req, t, minutos);
        cuentas.anotar('en vivo', { actor: req.user.email, objetivo: await correoDe(t.user_id),
            detalle: t.terminada_en ? 'cortó la transmisión' : `${minutos > 0 ? '+' : ''}${minutos} min a la transmisión` });
        const p = respuesta(req, t);
        if (p) { delete p.token; delete p.url; }
        res.json({ enlace: p });
    } catch (e) {
        console.error('❌ admin/vivo/tiempo:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

// DELETE /api/admin/vivo/:id
const adminCortar = async (req, res) => {
    if (!dbLista()) return sinBase(res);
    try {
        const t = await enlaceParaAdmin(req, res);
        if (!t) return;
        t.terminada_en = new Date();
        await t.save();
        vivoDe(req)?.cortar(t._id.toString(), 'cortada');
        cuentas.anotar('en vivo', { actor: req.user.email, objetivo: await correoDe(t.user_id), detalle: 'cortó la transmisión' });
        res.json({ enlace: null });
    } catch (e) {
        console.error('❌ admin/vivo/cortar:', e.message);
        res.status(500).json({ message: 'Error interno del servidor' });
    }
};

/** Al bloquear o eliminar una cuenta: sus enlaces dejan de valer. */
async function terminarDeUsuario(req, userId) {
    try {
        await Transmision.updateMany({ user_id: userId, terminada_en: null }, { $set: { terminada_en: new Date() } });
    } catch (_) { /* sin base: igual se desconecta */ }
    vivoDe(req)?.cortarDeUsuario(userId);
}

module.exports = { miEnlace, crear, cambiarTiempo, cortar, consultaPublica, adminLista, adminTiempo, adminCortar, terminarDeUsuario };
