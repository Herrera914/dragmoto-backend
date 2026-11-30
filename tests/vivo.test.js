// Pruebas de "ver en vivo con un enlace (QR)" con MongoDB en memoria (no toca la base real)
const { MongoMemoryServer } = require('mongodb-memory-server-core');
const { spawn } = require('child_process');
const path = require('path');
const { io } = require('socket.io-client');
const mongoose = require('mongoose');
const BASE = 'http://localhost:3996';
let fallos = 0;
const ok = (c, m) => { console.log((c ? '  OK  ' : '  XX  ') + m); if (!c) fallos++; };
const req = async (method, p, body, token, client) => {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (client) h['X-DragMoto-Client'] = client;
  const r = await fetch(BASE + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { s: r.status, j };
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Espectador: guarda todo lo que recibe. */
function espectador(token) {
  return new Promise((resolve) => {
    const s = io(BASE, { transports: ['websocket'], auth: { ver: token }, reconnection: false });
    const ev = { live: [], cdi: [], runs: [], tiempo: [], fin: [], info: null, moto: [], cortado: null, error: null };
    s.on('vivo_info', d => { ev.info = d; resolve({ s, ev }); });
    s.on('live_point', d => ev.live.push(d));
    s.on('cdi_point', d => ev.cdi.push(d));
    s.on('run_completed', d => ev.runs.push(d));
    s.on('vivo_tiempo', d => ev.tiempo.push(d));
    s.on('vivo_fin', d => ev.fin.push(d));
    s.on('moto_status', d => ev.moto.push(d));
    s.on('disconnect', why => { ev.cortado = why; });
    s.on('connect_error', e => { ev.error = e; resolve({ s, ev }); });
  });
}
const esperar = async (cond, ms = 2000) => { const t = Date.now(); while (Date.now() - t < ms) { if (cond()) return true; await sleep(30); } return cond(); };
const punto = (T, v, extra) => req('POST', '/api/runs/live', { speed_kmh: v, acceleration: 1, distance: 10, timestamp: Date.now(), session_id: 'x', lat: 4.6, lon: -74.1, ...extra }, T, 'app');

(async () => {
  const mem = await MongoMemoryServer.create();
  const uri = mem.getUri('dragmoto');
  const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: '3996', MONGO_URI: uri, JWT_SECRET: 'prueba-local-0123456789' } });
  let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  for (let i = 0; i < 40; i++) { try { const h = await req('GET', '/api/health'); if (h.j && h.j.db_conectada) break; } catch (_) {} await sleep(250); }
  await sleep(500);
  const abiertos = [];

  try {
    const a = await req('POST', '/api/auth/register', { email: 'admin@test.com', password: 'secreto1', name: 'Dueño' });
    const A = a.j.token;
    const b = await req('POST', '/api/auth/register', { email: 'beto@test.com', password: 'secreto2', name: 'Beto' });
    const B = b.j.token, idB = b.j.user.id;
    await req('PATCH', '/api/admin/usuarios/' + idB, { estado: 'activo' }, A);

    console.log('Crear el enlace');
    ok((await req('GET', '/api/vivo')).s === 401, 'sin sesión no se puede crear ni ver el enlace');
    const nada = await req('GET', '/api/vivo', null, A);
    ok(nada.s === 200 && nada.j.enlace === null, 'al principio no hay transmisión');
    const c1 = await req('POST', '/api/vivo', {}, A);
    const e1 = c1.j && c1.j.enlace;
    const dur = e1 ? new Date(e1.expira_en).getTime() - Date.now() : 0;
    ok(c1.s === 201 && e1 && e1.token.length >= 20 && e1.url === '/ver/' + e1.token, 'crea un enlace con un código largo');
    ok(dur > 59 * 60e3 && dur <= 60 * 60e3 + 50, 'dura 1 hora (' + dur + ' ms)');
    const c2 = await req('POST', '/api/vivo', {}, A);
    ok(c2.s === 200 && c2.j.enlace.token === e1.token, 'pedirlo otra vez devuelve el mismo (no crea otro)');

    console.log('Página pública');
    const pub = await req('GET', '/api/vivo/publico/' + e1.token);
    ok(pub.s === 200 && pub.j.piloto === 'Dueño' && !JSON.stringify(pub.j).includes('admin@test.com'), 'la consulta pública da el nombre del piloto, no el correo');
    ok((await req('GET', '/api/vivo/publico/noexisteestecodigo12')).s === 404, 'un código inventado no existe');
    const pagina = await fetch(BASE + '/ver/' + e1.token);
    ok(pagina.status === 200 && (await pagina.text()).includes('DragMoto') && pagina.headers.get('referrer-policy') === 'no-referrer', '/ver/<código> sirve la página sin filtrar el código');

    console.log('Espectador conectado');
    const v1 = await espectador(e1.token); abiertos.push(v1.s);
    ok(!v1.ev.error && v1.ev.info && v1.ev.info.piloto === 'Dueño' && v1.ev.info.moto_conectada === false, 'el espectador entra sin cuenta y recibe el estado');
    const malo = await espectador('noexisteestecodigo12'); abiertos.push(malo.s);
    ok(malo.ev.error && malo.ev.error.message === 'vivo' && malo.ev.error.data.code === 'no_existe', 'con un código inventado no entra');
    const mio = await req('GET', '/api/vivo', null, A);
    ok(mio.j.enlace.espectadores === 1, 'el dueño ve cuántos están mirando');

    console.log('Solo puede mirar');
    v1.s.emit('web_trigger_prepare');
    v1.s.emit('live_point_from_android', { speed_kmh: 999 });
    v1.s.emit('register', { tipo: 'android' });
    await sleep(300);
    const cmd = await req('GET', '/api/telemetry/command', null, A, 'app');
    ok(cmd.j.command === null, 'el espectador no puede mandar PREPARAR a la moto');
    ok(!v1.ev.live.some(p => p.speed_kmh === 999), 'ni inventar puntos en vivo');
    ok((await req('GET', '/api/runs')).s === 401, 'ni leer carreras (no tiene sesión)');

    console.log('Datos en vivo y ubicación solo en carrera');
    const dueño = await new Promise(r => { const s = io(BASE, { transports: ['websocket'], auth: { token: A } }); s.on('connect', () => r(s)); });
    abiertos.push(dueño);
    const delDueño = []; dueño.on('live_point', d => delDueño.push(d));
    await punto(A, 0);
    await esperar(() => v1.ev.live.length >= 1);
    ok(v1.ev.live[0] && v1.ev.live[0].speed_kmh === 0 && v1.ev.live[0].lat === null, 'quieto en la salida: el espectador no ve la ubicación');
    await esperar(() => delDueño.length >= 1);
    ok(delDueño[0] && delDueño[0].lat === 4.6, 'el dueño sí la sigue viendo en su panel');
    await punto(A, 12, { lat: 4.6001 });
    await esperar(() => v1.ev.live.length >= 2);
    ok(v1.ev.live[1].lat === 4.6001 && v1.ev.live[1].en_carrera === true, 'al arrancar: ve la ubicación');
    await punto(A, 80, { lat: 4.602 });
    await esperar(() => v1.ev.live.length >= 3);
    ok(v1.ev.live[2].lat === 4.602, 'durante la pasada la sigue viendo');

    const cdi = await req('POST', '/api/telemetry/cdi', { rpm: 9000, advance: 30, volts: 13 }, A, 'app');
    await esperar(() => v1.ev.cdi.length >= 1);
    ok(cdi.s === 200 && v1.ev.cdi[0] && v1.ev.cdi[0].rpm === 9000, 'recibe las RPM del CDI');

    await req('POST', '/api/runs', { created_at: Date.now(), top_speed: 131, total_distance: 402, vehicle_name: 'Misil', quarter_mile: 13.9 }, A, 'app');
    await esperar(() => v1.ev.runs.length >= 1);
    ok(v1.ev.runs[0] && v1.ev.runs[0].quarter_mile === 13.9 && v1.ev.runs[0].id === undefined, 'recibe el resultado de la pasada (sin el id de la carrera)');
    await punto(A, 40, { lat: 4.603 });
    await esperar(() => v1.ev.live.length >= 4);
    ok(v1.ev.live[3].lat === null, 'de vuelta a los pits (sin detenerse) no ve la ubicación');
    await punto(A, 0);
    await punto(A, 15, { lat: 4.604 });
    await esperar(() => v1.ev.live.length >= 6);
    ok(v1.ev.live[5].lat === 4.604, 'la siguiente salida desde quieto vuelve a mostrarla');

    const otro = await punto(B, 50, { lat: 9.9 });
    await sleep(200);
    ok(otro.s === 200 && !v1.ev.live.some(p => p.lat === 9.9 || p.speed_kmh === 50), 'no recibe nada de otras cuentas');
    const tarde = await espectador(e1.token); abiertos.push(tarde.s);
    ok(tarde.ev.info.resultado && tarde.ev.info.resultado.quarter_mile === 13.9, 'quien llega tarde ve la última pasada');

    console.log('Más o menos tiempo');
    ok((await req('PATCH', '/api/vivo', { minutos: 'mucho' }, A)).s === 400, 'minutos inválidos: 400');
    const antes = new Date(e1.expira_en).getTime();
    const mas = await req('PATCH', '/api/vivo', { minutos: 30 }, A);
    ok(mas.s === 200 && Math.abs(new Date(mas.j.enlace.expira_en).getTime() - antes - 30 * 60e3) < 2000, '+30 min');
    await esperar(() => v1.ev.tiempo.length >= 1);
    ok(v1.ev.tiempo[0] && new Date(v1.ev.tiempo[0].expira_en).getTime() === new Date(mas.j.enlace.expira_en).getTime(), 'el espectador ve el nuevo tiempo al momento');
    const tope = await req('PATCH', '/api/vivo', { minutos: 1440 }, A);
    ok(new Date(tope.j.enlace.expira_en).getTime() - Date.now() <= 24 * 3600e3 + 1000, 'nunca más de 24 h');
    const menos = await req('PATCH', '/api/vivo', { minutos: -1440 }, A);
    ok(menos.s === 200 && menos.j.enlace === null, 'quitarle todo el tiempo la corta');
    await esperar(() => v1.ev.cortado !== null);
    ok(v1.ev.fin.length && v1.ev.cortado === 'io server disconnect', 'el espectador queda fuera al momento');
    const pub2 = await req('GET', '/api/vivo/publico/' + e1.token);
    ok(pub2.s === 404 && pub2.j.code === 'vencido', 'el enlace dice que la transmisión terminó');
    const re = await espectador(e1.token); abiertos.push(re.s);
    ok(re.ev.error && re.ev.error.data.code === 'vencido', 'y ya no se puede volver a entrar');

    console.log('Vence sola');
    const e2 = (await req('POST', '/api/vivo', {}, A)).j.enlace;
    ok(e2.token !== e1.token, 'un enlace nuevo trae otro código');
    await mongoose.connect(uri);
    await mongoose.connection.db.collection('transmisions').updateOne({ token: e2.token }, { $set: { expira_en: new Date(Date.now() + 2000) } });
    const v2 = await espectador(e2.token); abiertos.push(v2.s);
    ok(!v2.ev.error, 'entra mientras sigue vigente');
    await esperar(() => v2.ev.cortado !== null, 9000);
    ok(v2.ev.fin[0] && v2.ev.fin[0].motivo === 'vencida' && v2.ev.cortado === 'io server disconnect', 'al vencer, el espectador queda fuera solo');

    console.log('Código nuevo y cortar');
    const e3 = (await req('POST', '/api/vivo', {}, A)).j.enlace;
    const v3 = await espectador(e3.token); abiertos.push(v3.s);
    const e4 = (await req('POST', '/api/vivo', { nuevo: true }, A)).j.enlace;
    await esperar(() => v3.ev.cortado !== null);
    ok(e4.token !== e3.token && v3.ev.cortado === 'io server disconnect', '"Código nuevo": el QR anterior deja de servir y saca a quienes miraban');
    const v4 = await espectador(e4.token); abiertos.push(v4.s);
    ok((await req('DELETE', '/api/vivo', null, A)).s === 200, 'cortar la transmisión');
    await esperar(() => v4.ev.cortado !== null);
    ok(v4.ev.fin[0] && v4.ev.fin[0].motivo === 'cortada', 'quienes miran se desconectan al cortarla');
    ok((await req('GET', '/api/vivo', null, A)).j.enlace === null, 'ya no hay transmisión activa');

    console.log('Administrador');
    const eB = (await req('POST', '/api/vivo', {}, B)).j.enlace;
    const vB = await espectador(eB.token); abiertos.push(vB.s);
    ok((await req('GET', '/api/admin/vivo', null, B)).s === 403, 'un usuario normal no ve las transmisiones de otros');
    const lista = await req('GET', '/api/admin/vivo', null, A);
    const fila = lista.j && lista.j.find(x => x.usuario.email === 'beto@test.com');
    ok(lista.s === 200 && fila && fila.espectadores === 1 && fila.token === undefined, 'el admin ve la transmisión de Beto y cuántos miran (sin el código)');
    const adm = await req('PATCH', '/api/admin/vivo/' + fila.id, { minutos: 60 }, A);
    ok(adm.s === 200 && new Date(adm.j.enlace.expira_en).getTime() - Date.now() > 115 * 60e3, 'el admin le da 1 hora más');
    await esperar(() => vB.ev.tiempo.length >= 1);
    ok(vB.ev.tiempo.length === 1, 'el espectador ve el tiempo que dio el admin');
    ok((await req('DELETE', '/api/admin/vivo/' + fila.id, null, A)).s === 200, 'el admin la corta');
    await esperar(() => vB.ev.cortado !== null);
    ok(vB.ev.cortado === 'io server disconnect', 'el espectador de Beto queda fuera');
    ok((await req('DELETE', '/api/admin/vivo/' + fila.id, null, A)).s === 404, 'cortarla otra vez: ya terminó');

    console.log('Cuenta bloqueada');
    const eB2 = (await req('POST', '/api/vivo', {}, B)).j.enlace;
    const vB2 = await espectador(eB2.token); abiertos.push(vB2.s);
    await req('PATCH', '/api/admin/usuarios/' + idB, { estado: 'bloqueado' }, A);
    await esperar(() => vB2.ev.cortado !== null);
    ok(vB2.ev.cortado === 'io server disconnect', 'al bloquear a Beto, quienes miraban su moto quedan fuera');
    ok((await req('GET', '/api/vivo/publico/' + eB2.token)).s === 404, 'y su enlace deja de valer');

    const act = await req('GET', '/api/admin/actividad', null, A);
    ok(act.j.some(x => x.accion === 'en vivo' && /1 hora más|\+60/.test(x.detalle)), 'los cambios del admin quedan en la actividad');
    ok(!log.includes(e1.token) && !log.includes(e2.token), 'los códigos no quedan en los registros del servidor');
  } catch (e) {
    console.error(e); fallos++;
  } finally {
    abiertos.forEach(s => { try { s.close(); } catch (_) {} });
    await mongoose.disconnect().catch(() => {});
    srv.kill();
    await mem.stop();
    console.log(fallos ? `\n✖ ${fallos} fallos` : '\n✔ todo OK');
    process.exit(fallos ? 1 : 0);
  }
})();
