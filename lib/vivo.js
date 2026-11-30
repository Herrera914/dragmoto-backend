const crypto      = require('crypto');
const mongoose    = require('mongoose');
const Transmision = require('../models/Transmision');
const User        = require('../models/User');
const cuentas     = require('./cuentas');

// ── Ver en vivo con un enlace (QR) ─────────────────────────────────
// Los espectadores entran a la sala 'v:<userId>' (datos) y 'e:<enlaceId>'
// (control: tiempo restante y corte). Nunca entran a 'u:<userId>', así que no
// reciben nada que no se les mande aquí, y el servidor no escucha ningún
// evento que ellos envíen.
//
// Ubicación: solo durante una pasada. La posición se manda desde que la moto
// arranca (≥ 5 km/h) hasta que la pasada termina, se detiene 10 s o pasan 2 min.

const MIN_DURACION  = 60 * 1000;
const MAX_ADELANTE  = 24 * 3600 * 1000;      // como mucho 24 h desde ahora
const DURACION_BASE = 60 * 60 * 1000;        // 1 hora por QR
const ARRANQUE_KMH  = 5;
const QUIETO_KMH    = 3;
const QUIETO_MS     = 10 * 1000;
const CARRERA_MAX_MS = 2 * 60 * 1000;
const SIN_DATOS_MS  = 30 * 1000;

const dbLista = () => mongoose.connection.readyState === 1;
const salaVer = (userId) => 'v:' + userId;
const salaEnlace = (id) => 'e:' + id;

function nuevoToken() { return crypto.randomBytes(16).toString('base64url'); }

/** Lo que ve el dueño o el admin de un enlace. */
function publico(t, espectadores) {
    return {
        id: t._id.toString(),
        token: t.token,
        url: '/ver/' + t.token,
        creada_en: t.creada_en,
        expira_en: t.expira_en,
        espectadores: espectadores || 0
    };
}

const vigente = (t) => t && !t.terminada_en && new Date(t.expira_en).getTime() > Date.now();

function crear(io, { motoConectada }) {
    const enlaces = new Map();    // enlaceId -> { userId, expira }  (solo los que tienen espectadores)
    const carreras = new Map();   // userId -> { enCarrera, desde, quietoDesde, ultimoAt, resultado, resultadoAt }

    function estado(userId) {
        let c = carreras.get(userId);
        if (!c) {
            c = { enCarrera: false, debeParar: false, desde: 0, quietoDesde: 0, ultimoAt: 0, ultimaV: 0, resultado: null, resultadoAt: 0 };
            carreras.set(userId, c);
        }
        return c;
    }
    const hayEspectadores = (userId) => !!io.sockets.adapter.rooms.get(salaVer(userId))?.size;
    const cuantos = (id) => io.sockets.adapter.rooms.get(salaEnlace(id))?.size || 0;

    /**
     * Decide si este punto lleva posición (solo durante la pasada). Una pasada
     * empieza al arrancar desde quieto (de < 5 a ≥ 5 km/h) y termina al
     * guardarse, al detenerse 10 s, a los 2 min o si dejan de llegar datos.
     * Después hay que detenerse antes de que empiece otra: ir rodando de
     * vuelta a los pits no muestra la ubicación.
     */
    function enCarrera(userId, v, ahora) {
        const c = estado(userId);
        if (c.enCarrera) {
            if (v < QUIETO_KMH) { if (!c.quietoDesde) c.quietoDesde = ahora; } else c.quietoDesde = 0;
            const largo = ahora - c.desde > CARRERA_MAX_MS;
            const sinDatos = ahora - c.ultimoAt > SIN_DATOS_MS;
            const quieto = c.quietoDesde && ahora - c.quietoDesde > QUIETO_MS;
            if (largo || sinDatos || quieto) { c.enCarrera = false; c.debeParar = true; }
        }
        if (!c.enCarrera) {
            const vieneDeQuieto = c.ultimoAt && ahora - c.ultimoAt < SIN_DATOS_MS && c.ultimaV < ARRANQUE_KMH;
            if (v < QUIETO_KMH) c.debeParar = false;
            else if (v >= ARRANQUE_KMH && vieneDeQuieto && !c.debeParar) {
                c.enCarrera = true; c.desde = ahora; c.quietoDesde = 0;
            }
        }
        c.ultimoAt = ahora; c.ultimaV = v;
        return c.enCarrera;
    }

    return {
        /** Punto GPS en vivo de la moto. */
        punto(userId, d) {
            userId = String(userId);
            const ahora = Date.now();
            const v = Number(d.speed_kmh) || 0;
            const conPosicion = enCarrera(userId, v, ahora);
            if (!hayEspectadores(userId)) return;
            const coord = (x, max) => (typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= max ? x : null);
            const lat = conPosicion ? coord(d.lat, 90) : null, lon = conPosicion ? coord(d.lon, 180) : null;
            const fin = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
            io.to(salaVer(userId)).emit('live_point', {
                speed_kmh: fin(v),
                acceleration: fin(d.acceleration),
                distance: fin(d.distance),
                timestamp: ahora,
                en_carrera: conPosicion,
                lat: lat !== null && lon !== null ? lat : null,
                lon: lat !== null && lon !== null ? lon : null
            });
        },

        cdi(userId, d) {
            userId = String(userId);
            if (hayEspectadores(userId)) io.to(salaVer(userId)).emit('cdi_point', d);
        },

        /** La pasada terminó y se guardó: resultado oficial. */
        terminada(userId, r) {
            userId = String(userId);
            const c = estado(userId);
            if (c.enCarrera) c.debeParar = true;
            c.enCarrera = false;
            const { id, synced_at, ...resto } = r || {};
            c.resultado = resto; c.resultadoAt = Date.now();
            if (hayEspectadores(userId)) io.to(salaVer(userId)).emit('run_completed', resto);
        },

        moto(userId, conectada) {
            userId = String(userId);
            if (hayEspectadores(userId)) io.to(salaVer(userId)).emit('moto_status', { conectada });
        },

        /** Valida el código de un espectador. { enlace } o { code, message }. */
        async autorizar(token) {
            if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return { code: 'no_existe', message: 'Este enlace no existe' };
            if (!dbLista()) return { code: 'sin_base', message: 'El servidor no está listo, intenta en un momento' };
            const t = await Transmision.findOne({ token }).lean();
            if (!t) return { code: 'no_existe', message: 'Este enlace no existe' };
            if (!vigente(t)) return { code: 'vencido', message: 'Esta transmisión ya terminó' };
            const cuenta = await cuentas.estadoDe(t.user_id.toString());
            if (!cuenta || cuenta.estado !== 'activo') return { code: 'vencido', message: 'Esta transmisión ya terminó' };
            const u = await User.findById(t.user_id).select('name').lean();
            return { enlace: t, piloto: (u && u.name) || 'Piloto' };
        },

        /** Un espectador se conectó con un enlace válido. */
        alConectar(socket, { enlace, piloto }) {
            const userId = enlace.user_id.toString(), id = enlace._id.toString();
            socket.join(salaVer(userId));
            socket.join(salaEnlace(id));
            enlaces.set(id, { userId, expira: new Date(enlace.expira_en).getTime() });
            const c = estado(userId);
            socket.emit('vivo_info', {
                piloto,
                expira_en: enlace.expira_en,
                moto_conectada: motoConectada(userId),
                // la última pasada, si terminó mientras el enlace estaba vigente
                resultado: c.resultado && c.resultadoAt >= new Date(enlace.creada_en).getTime() ? c.resultado : null
            });
        },

        /** Cambió la hora de vencimiento: avisa a quienes miran o los saca si ya venció. */
        cambiado(t) {
            const id = t._id.toString();
            if (!vigente(t)) return this.cortar(id, t.terminada_en ? 'cortada' : 'vencida');
            const e = enlaces.get(id);
            if (e) e.expira = new Date(t.expira_en).getTime();
            io.to(salaEnlace(id)).emit('vivo_tiempo', { expira_en: t.expira_en });
        },

        cortar(id, motivo) {
            id = String(id);
            enlaces.delete(id);
            io.to(salaEnlace(id)).emit('vivo_fin', { motivo });
            io.in(salaEnlace(id)).disconnectSockets(true);
        },

        /** La cuenta perdió el acceso (bloqueada o eliminada): fuera todos sus espectadores. */
        cortarDeUsuario(userId) {
            userId = String(userId);
            for (const [id, e] of enlaces) if (e.userId === userId) this.cortar(id, 'cortada');
            io.in(salaVer(userId)).disconnectSockets(true);
        },

        espectadores: cuantos,

        /** Revisa cada pocos segundos los enlaces que vencieron. */
        revisar() {
            const ahora = Date.now();
            for (const [id, e] of enlaces) {
                if (e.expira <= ahora) this.cortar(id, 'vencida');
                else if (!cuantos(id)) enlaces.delete(id);
            }
        }
    };
}

module.exports = { crear, nuevoToken, publico, vigente, MIN_DURACION, MAX_ADELANTE, DURACION_BASE, salaVer };
