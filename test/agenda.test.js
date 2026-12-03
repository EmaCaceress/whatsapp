const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: esperar } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { iniciarPanel } = require('../app');
const { clasificarFoto } = require('../clasificador-vision.cjs');

const inicio = Date.parse('2030-01-01T00:00:00-03:00');
const turno = minutos => inicio + minutos * 60_000;
const yo = { id: { _serialized: '123@g.us' }, name: 'Yo', isGroup: true };
const tecnicos = { id: { _serialized: '456@g.us' }, name: 'Técnicos', isGroup: true };
const contacto = { id: { _serialized: '789@c.us' }, name: 'Técnicos', isGroup: false };
const fotoSimulada = { mimetype: 'image/jpeg', data: '/9j/2Q==' };

class WhatsAppSimulado extends EventEmitter {
    constructor(enviar = async () => ({ id: 'confirmado' }), chats = [yo, tecnicos], contactos = []) {
        super();
        this.estado = 'CONNECTED';
        this.chats = chats;
        this.contactos = contactos;
        this.identidades = [];
        this.enviar = enviar;
    }

    async initialize() {
        if (this.estado === 'CONNECTED') this.emit('ready');
    }

    async getChats() {
        return this.chats;
    }

    async getContacts() {
        return this.contactos;
    }

    async getContactLidAndPhone(ids) {
        return this.identidades.filter(({ lid, pn }) => ids.includes(lid) || ids.includes(pn));
    }

    async getState() {
        return this.estado;
    }

    async sendMessage(...argumentos) {
        return this.enviar(...argumentos);
    }

    cambiarEstado(estado) {
        this.estado = estado;
        this.emit('change_state', estado);
    }

    recibirFoto(id, cambios = {}) {
        this.emit('message', {
            id: { _serialized: id }, type: 'image', from: yo.id._serialized, fromMe: false,
            author: contacto.id._serialized, downloadMedia: async () => fotoSimulada, ...cambios,
        });
    }
}

async function montar(t, client, preparar, clasificar) {
    const carpeta = mkdtempSync(path.join(os.tmpdir(), 'agenda-whatsapp-'));
    const databasePath = path.join(carpeta, 'agenda.sqlite');
    let panel;
    let instante = inicio;

    t.after(async () => {
        await panel?.cerrar();
        rmSync(databasePath, { force: true });
        rmdirSync(carpeta);
    });

    async function iniciar() {
        panel = await iniciarPanel({
            client, databasePath, port: 0, now: () => instante, pollInterval: 15, clasificar,
        });
    }
    preparar?.(databasePath);
    await iniciar();

    async function solicitar(ruta, cuerpo, method = cuerpo === undefined ? 'GET' : 'POST') {
        const opciones = { method };
        if (cuerpo !== undefined) {
            opciones.headers = { 'Content-Type': 'application/json' };
            opciones.body = JSON.stringify(cuerpo);
        }
        const respuesta = await fetch(`http://127.0.0.1:${panel.server.address().port}/api${ruta}`, opciones);
        return { status: respuesta.status, datos: await respuesta.json() };
    }

    return {
        databasePath,
        avanzar(minuto, milisegundos = 0) {
            instante = turno(minuto) + milisegundos;
        },
        async detener() {
            await panel.cerrar();
            panel = undefined;
        },
        iniciar,
        buscar(nombre, id) {
            return solicitar('/destinatarios', { nombre, id });
        },
        programar(texto, hora, destinatarioId = yo.id._serialized, fecha = '2030-01-01') {
            return solicitar('/mensajes', { texto, fecha, hora, destinatarioId });
        },
        repetir(texto, campos = {}) {
            return solicitar('/repetitivos', {
                texto, destinatarioId: yo.id._serialized, intervalo: 20, inicio: '08:00', fin: '15:00', ...campos,
            });
        },
        detenerRegla(id) {
            return solicitar(`/repetitivos/${id}/detener`, {});
        },
        reanudarRegla(id) {
            return solicitar(`/repetitivos/${id}/reanudar`, {});
        },
        reiniciarIntervalo(id) {
            return solicitar(`/repetitivos/${id}/reiniciar-intervalo`, {});
        },
        configurarReinicioConFoto(id, habilitado, minutosFotoSinIA) {
            return solicitar(`/repetitivos/${id}/reinicio-con-foto`, { habilitado, minutosFotoSinIA }, 'PATCH');
        },
        detenerTodas() {
            return solicitar('/repetitivos/detener-todos', {});
        },
        eliminar(lista, id) {
            return solicitar(`/${lista}/${id}`, undefined, 'DELETE');
        },
        vaciar(lista, ids) {
            return solicitar(`/${lista}`, { ids }, 'DELETE');
        },
        async agenda() {
            return (await solicitar('/mensajes')).datos;
        },
    };
}

async function hasta(comprobar) {
    const limite = Date.now() + 3000;
    while (Date.now() < limite) {
        const resultado = await comprobar();
        if (resultado) return resultado;
        await esperar(15);
    }
    assert.fail('El panel no mostró el estado esperado.');
}

test('requiere WhatsApp listo, un nombre existente y una selección explícita para homónimos', async t => {
    const client = new WhatsAppSimulado(undefined, [yo, tecnicos, contacto]);
    client.estado = 'OPENING';
    const control = await montar(t, client);
    assert.equal((await control.buscar('Yo')).status, 503);
    client.estado = 'CONNECTED';
    client.emit('ready');
    assert.equal((await control.buscar('Inexistente')).status, 404);
    assert.equal((await control.programar('Sin confirmar', '00:01')).status, 400);
    assert.equal((await control.repetir('Sin confirmar')).status, 400);

    const { datos } = await control.buscar('  tÉCNICOS  ');
    assert.equal(datos.destinatario, undefined);
    assert.deepEqual(datos.candidatos.map(chat => [chat.id, chat.tipo]), [
        [tecnicos.id._serialized, 'grupo'], [contacto.id._serialized, 'contacto'],
    ]);
    assert.equal((await control.programar('Ambiguo', '00:01', contacto.id._serialized)).status, 400);
    assert.equal((await control.buscar('Técnicos', yo.id._serialized)).status, 409);
    const elegido = await control.buscar('Técnicos', contacto.id._serialized);
    assert.deepEqual(elegido.datos.destinatario, { id: contacto.id._serialized, nombre: 'Técnicos', tipo: 'contacto' });
    assert.equal((await control.programar('Para el contacto', '00:01', contacto.id._serialized)).status, 201);
});

test('encuentra Gaitán Técnico en la agenda sin chat y confirma las sugerencias antes de programar', async t => {
    const gaitan = { id: { _serialized: '5491111114812@c.us' }, name: 'Gaitán Técnico', isMyContact: true };
    const envios = [];
    const client = new WhatsAppSimulado(async (id, texto) => {
        envios.push([id, texto]);
        return { id: 'simulado' };
    }, [yo], [gaitan]);
    const control = await montar(t, client);
    const id = gaitan.id._serialized;

    const parcial = await control.buscar('Gaitan');
    assert.equal(parcial.status, 200);
    assert.deepEqual(parcial.datos, {
        exacta: false,
        candidatos: [{ id, nombre: gaitan.name, tipo: 'contacto', terminacionTelefono: '4812' }],
    });
    assert.equal((await control.programar('Puntual', '00:01', id)).status, 400);
    assert.equal((await control.repetir('Repetitivo', { destinatarioId: id })).status, 400);
    const elegido = await control.buscar('Gaitan', id);
    assert.deepEqual(elegido.datos.destinatario, { id, nombre: gaitan.name, tipo: 'contacto' });
    const resultado = await control.buscar('  GAITAN   Tecnico  ');
    assert.deepEqual(resultado.datos.destinatario, elegido.datos.destinatario);

    const puntual = await control.programar('Puntual', '00:21', id);
    const repetitivo = await control.repetir('Repetitivo', { destinatarioId: id, inicio: '00:01', fin: '00:41' });
    assert.equal(puntual.status, 201);
    assert.equal(repetitivo.status, 201);
    assert.equal(puntual.datos.mensaje.destinatarioId, id);
    assert.equal(repetitivo.datos.regla.destinatarioId, id);

    client.contactos = [];
    control.avanzar(21);
    await hasta(async () => {
        const { enviados, repetitivos } = await control.agenda();
        return enviados.length === 1 && repetitivos[0].enviados === 1;
    });
    assert.deepEqual(envios.sort((a, b) => a[1].localeCompare(b[1])), [[id, 'Puntual'], [id, 'Repetitivo']]);
});

test('unifica a Vega Tecnico Personal por ID real y prioriza el nombre de agenda al buscar por cualquiera de los dos nombres', async t => {
    const chat = { id: { _serialized: '318900011@lid' }, name: 'Vega Tecnico Personal', timestamp: 1800000000 };
    const vega = { id: { _serialized: '5491111116365@c.us' }, name: 'Vega Técnico de Agenda' };
    const client = new WhatsAppSimulado(undefined, [chat], [vega]);
    client.identidades = [{ lid: chat.id._serialized, pn: vega.id._serialized }];
    const control = await montar(t, client);
    const esperado = { id: chat.id._serialized, nombre: vega.name, tipo: 'contacto' };

    assert.deepEqual((await control.buscar('Vega Tecnico Personal')).datos.destinatario, esperado);
    assert.deepEqual((await control.buscar('Vega Tecnico de Agenda')).datos.destinatario, esperado);
    const parcial = await control.buscar('Vega Tecnico');
    assert.deepEqual(parcial.datos.candidatos, [{
        ...esperado, actividad: 1800000000000, terminacionTelefono: '6365',
    }]);

    client.contactos = [{ ...vega, id: chat.id, name: 'Vega Técnico Personal' }];
    client.identidades = [];
    assert.deepEqual((await control.buscar('Vega Tecnico Personal')).datos.destinatario,
        { ...esperado, nombre: 'Vega Técnico Personal' });
});

test('distingue dos contactos homónimos y sigue buscando el grupo Yo por el nombre del chat', async t => {
    const primero = { id: { _serialized: '5491111111234@c.us' }, name: 'Gaitán Técnico' };
    const segundo = { id: { _serialized: '5491111111234@lid' }, name: 'Gaitán Técnico' };
    const client = new WhatsAppSimulado(undefined, [yo], [primero, segundo, { ...yo, name: 'Nombre de agenda' }]);
    client.identidades = [{ lid: segundo.id._serialized, pn: '5491111119876@c.us' }];
    const control = await montar(t, client);

    const resultado = await control.buscar('Gaitan Tecnico');
    assert.equal(resultado.datos.exacta, true);
    assert.deepEqual(resultado.datos.candidatos, [
        { id: primero.id._serialized, nombre: primero.name, tipo: 'contacto', terminacionTelefono: '1234' },
        { id: segundo.id._serialized, nombre: segundo.name, tipo: 'contacto', terminacionTelefono: '9876' },
    ]);
    assert.equal((await control.repetir('Ambiguo', { destinatarioId: segundo.id._serialized })).status, 400);
    assert.equal((await control.buscar('Gaitan Tecnico', segundo.id._serialized)).datos.destinatario.id, segundo.id._serialized);
    assert.deepEqual((await control.buscar(' yo ')).datos.destinatario, { id: yo.id._serialized, nombre: 'Yo', tipo: 'grupo' });
    assert.equal((await control.buscar('Nombre de agenda')).status, 404);
});

test('muestra la carga y los fallos de cada fuente sin confundirlos con una búsqueda sin resultados', async t => {
    const client = new WhatsAppSimulado();
    client.estado = 'OPENING';
    const control = await montar(t, client);
    client.emit('loading_screen', 40);
    assert.deepEqual(await control.buscar('Yo'), { status: 503, datos: { error: 'Cargando WhatsApp… 40%' } });
    client.estado = 'CONNECTED';
    client.emit('ready');

    for (const metodo of ['getChats', 'getContacts']) {
        const fallo = t.mock.method(client, metodo, async () => { throw new Error('Consulta simulada fallida'); });
        const resultado = await control.buscar('Inexistente');
        fallo.mock.restore();
        assert.equal(resultado.status, 503);
        assert.match(resultado.datos.error, /No se pudieron consultar los destinatarios/);
    }
    assert.equal((await control.buscar('Inexistente')).status, 404);
});

test('conserva los dos mensajes para Yo y el tercero para Técnicos al cambiar de chat y reiniciar', async t => {
    const llamadas = [];
    const { promise, resolve } = Promise.withResolvers();
    const client = new WhatsAppSimulado(async (id, texto, opciones) => {
        llamadas.push({ id, texto, opciones });
        await promise;
        return { id: 'confirmado' };
    });
    const control = await montar(t, client);

    try {
        assert.equal((await control.buscar(' yO ')).datos.destinatario.id, yo.id._serialized);
        assert.equal((await control.programar('  ', '00:03')).status, 400);
        assert.equal((await control.programar('Pasado', '00:00')).status, 400);
        assert.equal((await control.programar('Inválido', '00:03', yo.id._serialized, '2030-02-30')).status, 400);
        assert.equal((await control.programar('Segundo', '00:03')).status, 201);
        assert.equal((await control.programar('Primero', '00:01')).status, 201);
        assert.equal((await control.buscar('Técnicos')).datos.destinatario.id, tecnicos.id._serialized);
        control.avanzar(0.5);
        assert.equal((await control.programar('Tercero', '00:02', tecnicos.id._serialized)).status, 201);
        await control.detener();
        client.chats = [{ ...yo, name: 'Yo renombrado' }, tecnicos];
        await control.iniciar();

        const { programados } = await control.agenda();
        assert.deepEqual(programados.map(mensaje => [mensaje.texto, mensaje.destinatarioNombre, mensaje.programadoPara, mensaje.creadoEn]), [
            ['Tercero', 'Técnicos', turno(2), turno(0.5)], ['Primero', 'Yo', turno(1), inicio], ['Segundo', 'Yo', turno(3), inicio],
        ]);

        control.avanzar(1);
        await hasta(async () => (await control.agenda()).programados.some(mensaje => mensaje.estado === 'enviando'));
        const db = new DatabaseSync(control.databasePath, { readOnly: true });
        try {
            assert.equal(db.prepare('SELECT estado FROM mensajes WHERE texto = ?').get('Primero').estado, 'enviando');
        } finally {
            db.close();
        }
        await esperar(50);
        assert.deepEqual((await control.agenda()).enviados, []);
        assert.deepEqual(llamadas, [{ id: yo.id._serialized, texto: 'Primero', opciones: { waitUntilMsgSent: true } }]);

        control.avanzar(1.5);
        resolve();
        await hasta(async () => (await control.agenda()).enviados.length === 1);
        for (const minuto of [2, 3]) {
            control.avanzar(minuto);
            await hasta(async () => (await control.agenda()).enviados.length === minuto);
        }

        const resultado = await control.agenda();
        assert.deepEqual(resultado.programados, []);
        assert.deepEqual(resultado.enviados.map(mensaje => [mensaje.texto, mensaje.destinatarioNombre, mensaje.enviadoEn]), [
            ['Segundo', 'Yo', turno(3)], ['Tercero', 'Técnicos', turno(2)], ['Primero', 'Yo', turno(1.5)],
        ]);
        assert.deepEqual(llamadas.map(llamada => [llamada.id, llamada.texto]), [
            [yo.id._serialized, 'Primero'], [tecnicos.id._serialized, 'Tercero'], [yo.id._serialized, 'Segundo'],
        ]);
    } finally {
        resolve();
    }
});

test('recupera avisos interrumpidos y vencidos sin reenviarlos', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async texto => llamadas.push(texto)));
    await control.buscar('Yo');
    await control.programar('En curso al apagarse', '00:01');
    await control.programar('Pendiente al apagarse', '00:02');
    await control.detener();

    const db = new DatabaseSync(control.databasePath);
    db.prepare("UPDATE mensajes SET estado = 'enviando' WHERE texto = ?").run('En curso al apagarse');
    db.close();
    control.avanzar(3);
    await control.iniciar();
    await esperar(50);

    const { programados, enviados } = await control.agenda();
    assert.deepEqual(programados.map(mensaje => mensaje.estado), ['vencido', 'revisar']);
    assert.deepEqual(enviados, []);
    assert.deepEqual(llamadas, []);
});

test('migra la agenda anterior y solo asigna un ID a un grupo Yo inequívoco', async t => {
    let intentos = 0;
    const client = new WhatsAppSimulado(async id => {
        assert.equal(id, yo.id._serialized);
        intentos += 1;
        return intentos === 1 ? undefined : { id: 'confirmado' };
    });
    const control = await montar(t, client, databasePath => {
        const db = new DatabaseSync(databasePath);
        try {
            db.exec(`
                CREATE TABLE mensajes (id INTEGER PRIMARY KEY, texto TEXT NOT NULL,
                    programadoPara INTEGER NOT NULL, estado TEXT NOT NULL DEFAULT 'pendiente', enviadoEn INTEGER, detalle TEXT);
            `);
            const insertar = db.prepare('INSERT INTO mensajes (texto, programadoPara, estado, enviadoEn) VALUES (?, ?, ?, ?)');
            insertar.run('Historial anterior', turno(-60), 'enviado', turno(-60));
            ['Desconectado', 'Falta el grupo', 'Nombre ambiguo', 'Sin confirmación', 'Legado exitoso'].forEach((texto, i) => {
                insertar.run(texto, turno(i + 1), 'pendiente', null);
            });
        } finally {
            db.close();
        }
    });

    assert.deepEqual((await control.agenda()).enviados.map(mensaje => [mensaje.texto, mensaje.destinatarioNombre]), [
        ['Historial anterior', 'Yo'],
    ]);
    const anterior = async texto => (await control.agenda()).programados.find(mensaje => mensaje.texto === texto);
    assert.deepEqual((await control.agenda()).programados.map(({ texto, creadoEn }) => [texto, creadoEn]), [
        ['Legado exitoso', null], ['Sin confirmación', null], ['Nombre ambiguo', null], ['Falta el grupo', null], ['Desconectado', null],
    ]);

    client.estado = 'TIMEOUT';
    control.avanzar(1);
    await hasta(async () => (await anterior('Desconectado')).estado === 'desconectado');

    client.estado = 'CONNECTED';
    const contactoYo = { ...contacto, name: 'Yo' };
    client.chats = [contactoYo, { ...yo, name: 'yo' }];
    control.avanzar(2);
    await hasta(async () => (await anterior('Falta el grupo')).detalle?.includes('No se encontró'));

    client.chats = [yo, { ...yo, id: { _serialized: '999@g.us' } }];
    control.avanzar(3);
    await hasta(async () => (await anterior('Nombre ambiguo')).detalle?.includes('más de un grupo'));

    client.chats = [contactoYo, yo];
    control.avanzar(4);
    await hasta(async () => (await anterior('Sin confirmación')).estado === 'error');
    assert.equal(intentos, 1);
    control.avanzar(5);
    const final = await hasta(async () => {
        const agenda = await control.agenda();
        return agenda.enviados.length === 2 && agenda;
    });
    assert.deepEqual(final.enviados.map(mensaje => [mensaje.texto, mensaje.destinatarioId]), [
        ['Legado exitoso', yo.id._serialized], ['Historial anterior', null],
    ]);
    assert.deepEqual(final.programados.map(mensaje => mensaje.destinatarioId), [yo.id._serialized, null, null, null]);
});

test('espera desde las 14:20, confirma a las 14:40 y las 15:00 y pasa a la próxima franja diaria', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (id, texto, opciones) => {
        llamadas.push([id, texto, opciones]);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');
    for (const intervalo of [0, -1, 1.5, '20']) {
        assert.equal((await control.repetir('Inválido', { intervalo })).status, 400);
    }
    for (const fin of ['08:00', '07:59', '24:00']) {
        assert.equal((await control.repetir('Franja inválida', { fin })).status, 400);
    }

    control.avanzar(850);
    const { status, datos: { regla } } = await control.repetir('Te pido una foto', { inicio: '14:20' });
    assert.equal(status, 201);
    assert.equal(regla.proximoEnvio, turno(880));
    assert.equal(regla.enviados, 0);
    for (const minuto of [859, 860, 879]) {
        control.avanzar(minuto);
        await esperar(35);
        const [actual] = (await control.agenda()).repetitivos;
        assert.equal(actual.proximoEnvio, turno(880));
        assert.equal(actual.enviados, 0);
        assert.equal(llamadas.length, 0);
    }
    for (const minuto of [880, 900]) {
        control.avanzar(minuto);
        const total = (minuto - 860) / 20;
        const actualizado = await hasta(async () => {
            const [actual] = (await control.agenda()).repetitivos;
            return actual.enviados === total && actual;
        });
        assert.equal(actualizado.proximoEnvio, turno(minuto === 900 ? 1440 + 880 : 900));
    }
    assert.equal(llamadas.length, 2);
    assert.deepEqual(llamadas[0], [yo.id._serialized, 'Te pido una foto', { waitUntilMsgSent: true }]);
    assert.deepEqual((await control.agenda()).enviados, []);

    await control.detener();
    await control.iniciar();
    const [guardado] = (await control.agenda()).repetitivos;
    assert.equal(guardado.enviados, 2);
    assert.equal(guardado.proximoEnvio, turno(1440 + 880));
});

test('ubica reglas nuevas sobre intervalos anclados al inicio de la franja', async t => {
    const control = await montar(t, new WhatsAppSimulado());
    await control.buscar('Yo');
    control.avanzar(870);
    const { regla } = (await control.repetir('Creada a las 14:30', { inicio: '14:20' })).datos;
    assert.equal(regla.proximoEnvio, turno(880));
    await control.detenerRegla(regla.id);

    control.avanzar(885);
    assert.equal((await control.repetir('Creada a las 14:45', { inicio: '14:20' })).datos.regla.proximoEnvio, turno(900));
    assert.equal((await control.repetir('Con envío inicial, creada a las 14:45', {
        inicio: '14:20', enviarAlInicio: true,
    })).datos.regla.proximoEnvio, turno(900));
    assert.equal((await control.repetir('Turno justo al cierre', { inicio: '14:20', intervalo: 40 })).datos.regla.proximoEnvio, turno(900));
    const franjaCorta = await control.repetir('Franja demasiado corta', { inicio: '14:20', intervalo: 41, enviarAlInicio: false });
    assert.equal(franjaCorta.status, 400);
    assert.match(franjaCorta.datos.error, /No entraría ningún envío/);
    control.avanzar(901);
    assert.equal((await control.repetir('Creada después del cierre', { inicio: '14:20' })).datos.regla.proximoEnvio, turno(1440 + 880));
});

test('el envío inicial sale a las 14:20 cada día y admite un intervalo mayor que la franja', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');
    const campos = { inicio: '14:20', enviarAlInicio: true };
    assert.equal((await control.repetir('Opción inválida', { ...campos, enviarAlInicio: 'true' })).status, 400);
    control.avanzar(850);
    const normal = await control.repetir('Cada 20 minutos', campos);
    const larga = await control.repetir('Cada 41 minutos', { ...campos, intervalo: 41 });
    for (const respuesta of [normal, larga]) {
        assert.equal(respuesta.status, 201);
        assert.equal(respuesta.datos.regla.proximoEnvio, turno(860));
        assert.equal(respuesta.datos.regla.enviarAlInicio, 1);
    }

    const reglas = async () => (await control.agenda()).repetitivos;
    control.avanzar(859);
    await esperar(35);
    assert.deepEqual(llamadas, []);
    for (const [minuto, total, siguiente] of [[860, 1, 880], [880, 2, 900], [900, 3, 1440 + 860]]) {
        control.avanzar(minuto);
        const [cada41, cada20] = await hasta(async () => {
            const actuales = await reglas();
            return actuales[0].enviados === 1 && actuales[1].enviados === total && actuales;
        });
        assert.equal(cada20.proximoEnvio, turno(siguiente));
        assert.equal(cada41.proximoEnvio, turno(1440 + 860));
    }

    await control.detener();
    await control.iniciar();
    await esperar(35);
    assert.deepEqual((await reglas()).map(({ enviados, enviarAlInicio }) => [enviados, enviarAlInicio]), [[1, 1], [3, 1]]);
    assert.deepEqual(llamadas, ['Cada 20 minutos', 'Cada 41 minutos', 'Cada 20 minutos', 'Cada 20 minutos']);
    control.avanzar(1440 + 860);
    await hasta(async () => (await reglas()).every(({ enviados }, i) => enviados === [2, 4][i]));
    assert.deepEqual(llamadas.slice(-2), ['Cada 20 minutos', 'Cada 41 minutos']);
});

test('reanuda la misma regla a las 14:45 para el turno de las 15:00 después de recargar y reiniciar', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');
    const campos = { inicio: '14:20', enviarAlInicio: true };
    const { regla } = (await control.repetir('Reanudar esta', campos)).datos;
    const { regla: otra } = (await control.repetir('Dejar detenida', campos)).datos;
    await control.detenerRegla(otra.id);
    control.avanzar(860);
    const antes = await hasta(async () => {
        const [, actual] = (await control.agenda()).repetitivos;
        return actual.enviados === 1 && actual;
    });
    const detenida = { ...antes, estado: 'detenido', proximoEnvio: null };
    assert.deepEqual((await control.detenerRegla(regla.id)).datos.regla, detenida);
    assert.deepEqual((await control.agenda()).repetitivos[1], detenida);

    await control.detener();
    control.avanzar(885);
    await control.iniciar();
    assert.deepEqual((await control.agenda()).repetitivos[1], detenida);
    const reanudada = { ...antes, proximoEnvio: turno(900) };
    assert.deepEqual((await control.reanudarRegla(regla.id)).datos.regla, reanudada);
    assert.deepEqual((await control.agenda()).repetitivos, [
        { ...otra, estado: 'detenido', proximoEnvio: null }, reanudada,
    ]);
    await esperar(35);
    assert.deepEqual(llamadas, ['Reanudar esta']);

    control.avanzar(900);
    await hasta(async () => (await control.agenda()).repetitivos[1].enviados === 2);
    assert.deepEqual(llamadas, ['Reanudar esta', 'Reanudar esta']);
    assert.equal((await control.agenda()).repetitivos[1].proximoEnvio, turno(1440 + 860));
});

test('reinicia a las 14:15, cancela el turno de las 14:20 y conserva el ritmo tras reiniciar el panel', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (id, texto) => {
        llamadas.push([id, texto]);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');
    const campos = { inicio: '13:40' };
    const { regla } = (await control.repetir('Pedir foto', campos)).datos;
    const { regla: otra } = (await control.repetir('Otra regla', campos)).datos;
    const reglas = async () => (await control.agenda()).repetitivos;
    const porId = async id => (await reglas()).find(regla => regla.id === id);
    assert.equal((await control.reiniciarIntervalo(regla.id)).status, 409);
    assert.equal((await control.reiniciarIntervalo(999)).status, 404);

    control.avanzar(840);
    await hasta(async () => (await reglas()).every(({ enviados }) => enviados === 1));
    const anterior = await porId(regla.id);
    const otraAntes = await porId(otra.id);
    assert.equal(anterior.proximoEnvio, turno(860));
    assert.equal(otraAntes.proximoEnvio, turno(860));
    control.avanzar(855);
    const esperada = { ...anterior, reiniciadoEn: turno(855), proximoEnvio: turno(875) };
    assert.deepEqual(await control.reiniciarIntervalo(regla.id), { status: 200, datos: { regla: esperada } });
    assert.deepEqual(await porId(otra.id), otraAntes);
    assert.deepEqual(llamadas, [[yo.id._serialized, 'Pedir foto'], [yo.id._serialized, 'Otra regla']]);

    await control.detener();
    control.avanzar(858);
    await control.iniciar();
    assert.deepEqual(await porId(regla.id), esperada);

    for (const [minuto, id, texto, total, proximo] of [
        [860, otra.id, 'Otra regla', 2, 880],
        [875, regla.id, 'Pedir foto', 2, 895],
        [880, otra.id, 'Otra regla', 3, 900],
        [895, regla.id, 'Pedir foto', 3, 1440 + 840],
    ]) {
        const llamadasAntes = llamadas.length;
        control.avanzar(minuto);
        const actual = await hasta(async () => {
            const item = await porId(id);
            return item.enviados === total && item;
        });
        assert.equal(actual.proximoEnvio, turno(proximo));
        assert.deepEqual(llamadas.slice(llamadasAntes), [[yo.id._serialized, texto]]);
    }
});

test('el turno reiniciado puede coincidir con el cierre, y si lo supera usa el horario habitual del día siguiente', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');
    const campos = { inicio: '14:30' };
    const { regla: exacta } = (await control.repetir('Cae al cierre', { ...campos, enviarAlInicio: true })).datos;
    const { regla: excedida } = (await control.repetir('Supera el cierre', campos)).datos;
    const reglas = async () => (await control.agenda()).repetitivos;

    control.avanzar(870);
    await hasta(() => llamadas.length === 1);
    control.avanzar(880);
    assert.equal((await control.reiniciarIntervalo(exacta.id)).datos.regla.proximoEnvio, turno(900));
    control.avanzar(880, 1);
    assert.equal((await control.reiniciarIntervalo(excedida.id)).datos.regla.proximoEnvio, turno(1440 + 890));
    control.avanzar(890);
    await esperar(35);
    assert.deepEqual(llamadas, ['Cae al cierre']);
    control.avanzar(900);
    await hasta(async () => (await reglas()).some(({ enviados }) => enviados === 2));
    assert.deepEqual(llamadas, ['Cae al cierre', 'Cae al cierre']);
    assert.deepEqual((await reglas()).map(({ proximoEnvio, enviados }) => [proximoEnvio, enviados]), [
        [turno(1440 + 890), 0], [turno(1440 + 870), 2],
    ]);
    control.avanzar(900, 1);
    assert.equal((await control.reiniciarIntervalo(exacta.id)).status, 409);
    control.avanzar(1440 + 870);
    await hasta(() => llamadas.length === 3);
    control.avanzar(1440 + 890);
    await hasta(() => llamadas.length === 5);
    assert.deepEqual(llamadas.slice(2), ['Cae al cierre', 'Cae al cierre', 'Supera el cierre']);
});

test('invalida un turno ya leído por el planificador y bloquea el reinicio de una regla que está enviando', async t => {
    const llamadas = [];
    const enCurso = Promise.withResolvers();
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        if (texto === 'En curso') await enCurso.promise;
        return { id: 'confirmado' };
    }));

    try {
        await control.buscar('Yo');
        const campos = { inicio: '13:40' };
        const { regla: primera } = (await control.repetir('En curso', campos)).datos;
        const { regla: segunda } = (await control.repetir('En cola', campos)).datos;
        control.avanzar(840);
        await hasta(() => llamadas.length === 1);
        assert.equal((await control.reiniciarIntervalo(primera.id)).status, 409);
        await control.detenerRegla(primera.id);
        await control.reanudarRegla(primera.id);
        assert.equal((await control.agenda()).repetitivoEnCurso, primera.id);
        assert.equal((await control.reiniciarIntervalo(primera.id)).status, 409);
        await control.detenerRegla(primera.id);

        control.avanzar(840, 59_500);
        const respuesta = await control.reiniciarIntervalo(segunda.id);
        assert.equal(respuesta.status, 200);
        assert.equal(respuesta.datos.regla.proximoEnvio, turno(860) + 59_500);
        enCurso.resolve();
        await hasta(async () => (await control.agenda()).repetitivoEnCurso === null);
        assert.deepEqual(llamadas, ['En curso']);
        assert.equal((await control.reiniciarIntervalo(primera.id)).status, 409);

        control.avanzar(861);
        const actual = await hasta(async () => {
            const [regla] = (await control.agenda()).repetitivos;
            return regla.enviados === 1 && regla;
        });
        assert.equal(actual.proximoEnvio, turno(880) + 59_500);
        assert.deepEqual(llamadas, ['En curso', 'En cola']);
    } finally {
        enCurso.resolve();
    }
});

test('salta intervalos durante desconexiones y apagados, y conserva el contador ante un fallo', async t => {
    const llamadas = [];
    const client = new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        return llamadas.length === 2 ? undefined : { id: 'confirmado' };
    });
    const control = await montar(t, client);
    const actual = async () => (await control.agenda()).repetitivos[0];
    await control.buscar('Yo');
    await control.repetir('Recordatorio');

    control.avanzar(500);
    await hasta(async () => (await actual()).enviados === 1);
    control.avanzar(520);
    await hasta(async () => (await actual()).detalle?.includes('confirmación'));
    assert.equal((await actual()).enviados, 1);
    assert.equal((await actual()).proximoEnvio, turno(540));

    control.avanzar(539);
    client.cambiarEstado('TIMEOUT');
    control.avanzar(540.5);
    client.cambiarEstado('CONNECTED');
    await hasta(async () => (await actual()).proximoEnvio === turno(560));
    assert.equal(llamadas.length, 2);

    await control.detener();
    control.avanzar(560.5);
    await control.iniciar();
    assert.equal((await actual()).proximoEnvio, turno(580));
    assert.equal(llamadas.length, 2);
    control.avanzar(580);
    await hasta(async () => (await actual()).enviados === 2);
    assert.equal(llamadas.length, 3);
});

test('detener durante un envío conserva su confirmación y deja activa la otra regla para el mismo chat', async t => {
    const llamadas = [];
    const { promise, resolve } = Promise.withResolvers();
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        if (texto === 'Primera') await promise;
        return { id: 'confirmado' };
    }));

    try {
        await control.buscar('Yo');
        const { regla } = (await control.repetir('Primera')).datos;
        control.avanzar(1);
        await control.repetir('Segunda');
        control.avanzar(500);
        await hasta(() => llamadas.length === 1);
        await esperar(50);
        assert.deepEqual(llamadas, ['Primera']);
        assert.deepEqual((await control.agenda()).repetitivos.map(item => [item.texto, item.creadoEn, item.enviados]), [
            ['Segunda', turno(1), 0], ['Primera', inicio, 0],
        ]);
        assert.equal((await control.detenerRegla(regla.id)).datos.regla.estado, 'detenido');
        resolve();
        await hasta(async () => (await control.agenda()).repetitivos[0].enviados === 1);
        await control.detener();
        await control.iniciar();
        control.avanzar(520);
        await hasta(async () => (await control.agenda()).repetitivos[0].enviados === 2);
        assert.deepEqual(llamadas, ['Primera', 'Segunda', 'Segunda']);
        assert.deepEqual((await control.agenda()).repetitivos.map(item => [item.texto, item.estado, item.enviados, item.proximoEnvio]), [
            ['Segunda', 'activo', 2, turno(540)], ['Primera', 'detenido', 1, null],
        ]);
    } finally {
        resolve();
    }
});

test('detener todas conserva la confirmación en curso y no permite que vuelvan a activarse', async t => {
    const llamadas = [];
    const { promise, resolve } = Promise.withResolvers();
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        await promise;
        return { id: 'confirmado' };
    }));

    try {
        await control.buscar('Yo');
        const { regla: primera } = (await control.repetir('En curso')).datos;
        const { regla: segunda } = (await control.repetir('Activa')).datos;
        const { regla: tercera } = (await control.repetir('Ya detenida')).datos;
        const { regla: detenida } = (await control.detenerRegla(tercera.id)).datos;
        control.avanzar(500);
        await hasta(() => llamadas.length === 1);

        const resultado = await control.detenerTodas();
        assert.equal(resultado.status, 200);
        assert.deepEqual(new Set(resultado.datos.ids), new Set([primera.id, segunda.id]));
        const pausadas = [detenida, segunda, primera].map(regla => ({ ...regla, estado: 'detenido', proximoEnvio: null }));
        assert.deepEqual((await control.agenda()).repetitivos, pausadas);
        assert.deepEqual((await control.detenerTodas()).datos.ids, []);

        resolve();
        await hasta(async () => (await control.agenda()).repetitivos[2].enviados === 1);
        await control.detener();
        control.avanzar(520);
        await control.iniciar();
        await esperar(35);
        assert.deepEqual((await control.agenda()).repetitivos, [pausadas[0], pausadas[1], { ...pausadas[2], enviados: 1 }]);
        assert.deepEqual(llamadas, ['En curso']);
    } finally {
        resolve();
    }
});

test('una confirmación pendiente suma el envío sin reemplazar el turno elegido al reanudar', async t => {
    const llamadas = [];
    const { promise, resolve } = Promise.withResolvers();
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        await promise;
        return { id: 'confirmado' };
    }));

    try {
        await control.buscar('Yo');
        const { regla } = (await control.repetir('Reanudar durante el envío', { inicio: '14:20' })).datos;
        control.avanzar(880);
        await hasta(() => llamadas.length === 1);
        await control.detenerRegla(regla.id);
        control.avanzar(900);
        const { datos } = await control.reanudarRegla(regla.id);
        assert.equal(datos.regla.proximoEnvio, turno(1440 + 880));
        resolve();
        const actual = await hasta(async () => {
            const [regla] = (await control.agenda()).repetitivos;
            return regla.enviados === 1 && regla;
        });
        assert.deepEqual(actual, { ...datos.regla, enviados: 1 });
        assert.equal(llamadas.length, 1);
    } finally {
        resolve();
    }
});

test('un reinicio recupera una regla interrumpida sin repetir el turno ni sumar una confirmación desconocida', async t => {
    let llamadas = 0;
    const control = await montar(t, new WhatsAppSimulado(async () => ({ id: ++llamadas })));
    await control.buscar('Yo');
    await control.repetir('Recordatorio');
    await control.detener();

    const db = new DatabaseSync(control.databasePath);
    db.prepare("UPDATE repetitivos SET estado = 'enviando'").run();
    db.close();
    control.avanzar(500);
    await control.iniciar();
    const [recuperado] = (await control.agenda()).repetitivos;
    assert.equal(recuperado.enviados, 0);
    assert.equal(recuperado.proximoEnvio, turno(520));
    assert.match(recuperado.detalle, /sin confirmar/);
    control.avanzar(520);
    await hasta(async () => (await control.agenda()).repetitivos[0].enviados === 1);
    assert.equal(llamadas, 1);
});

test('recalcula reglas anteriores al arrancar y conserva su progreso', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');
    const campos = { inicio: '14:20' };
    await control.repetir('Inicio antiguo', campos);
    await control.repetir('Primer turno procesado', campos);
    await control.repetir('Franja completa', campos);
    await control.repetir('Intervalo largo', campos);
    await control.detener();

    const db = new DatabaseSync(control.databasePath);
    try {
        db.exec('ALTER TABLE repetitivos DROP COLUMN enviarAlInicio');
        db.exec('ALTER TABLE repetitivos DROP COLUMN reiniciadoEn');
        db.exec('DROP INDEX repetitivos_seguimiento');
        db.exec('ALTER TABLE repetitivos DROP COLUMN reiniciarConFoto');
        db.exec('ALTER TABLE repetitivos DROP COLUMN minutosFotoSinIA');
        db.exec('ALTER TABLE repetitivos DROP COLUMN ultimoEnvioEn');
        db.exec('ALTER TABLE repetitivos DROP COLUMN reinicioAutomaticoEn');
        db.exec('ALTER TABLE repetitivos DROP COLUMN pausarPorAlmuerzo');
        db.exec('ALTER TABLE repetitivos DROP COLUMN inicioAlmuerzo');
        db.exec('ALTER TABLE repetitivos DROP COLUMN finAlmuerzo');
        const actualizar = db.prepare('UPDATE repetitivos SET proximoEnvio = ?, enviados = ? WHERE texto = ?');
        actualizar.run(turno(860), 3, 'Inicio antiguo');
        actualizar.run(turno(900), 4, 'Primer turno procesado');
        actualizar.run(turno(1440 + 860), 5, 'Franja completa');
        actualizar.run(turno(860), 1, 'Intervalo largo');
        db.prepare('UPDATE repetitivos SET intervalo = 41 WHERE texto = ?').run('Intervalo largo');
    } finally {
        db.close();
    }

    control.avanzar(855);
    await control.iniciar();
    assert.ok((await control.agenda()).repetitivos.every(regla => regla.reiniciarConFoto === 0 && regla.minutosFotoSinIA === 5));
    assert.ok((await control.agenda()).repetitivos.every(regla =>
        regla.pausarPorAlmuerzo === 0 && regla.inicioAlmuerzo === '12:00' && regla.finAlmuerzo === '13:00'));
    assert.deepEqual((await control.agenda()).repetitivos.map(r => [r.estado, r.proximoEnvio, r.enviados, r.enviarAlInicio]), [
        ['sin_horario', null, 1, 0], ['activo', turno(1440 + 880), 5, 0],
        ['activo', turno(900), 4, 0], ['activo', turno(880), 3, 0],
    ]);
    control.avanzar(880);
    await hasta(async () => (await control.agenda()).repetitivos.some(r => r.texto === 'Inicio antiguo' && r.enviados === 4));
    assert.deepEqual(llamadas, ['Inicio antiguo']);
});

const franjaFotos = { inicio: '14:00', fin: '15:00', reiniciarConFoto: true };
const fotoValida = { cuenta: true, motivo: 'Selfie del técnico en la calle.' };
const medicion = { cuenta: false, motivo: 'Solo se ve la lectura del medidor.' };

function workersSimulado(resultado = fotoValida) {
    const peticiones = [];
    return {
        peticiones,
        clasificar: (imagen, ajustes) => clasificarFoto(imagen, {
            ...ajustes,
            env: {
                CLOUDFLARE_ACCOUNT_ID: 'cuenta-simulada', CLOUDFLARE_API_TOKEN: 'token-simulado',
                CLOUDFLARE_VISION_MODEL: '@cf/google/gemma-4-26b-a4b-it',
            },
            fetchImpl: async (_url, { body }) => {
                peticiones.push(JSON.parse(body).messages[0].content[1].image_url.url);
                const salida = await (typeof resultado === 'function' ? resultado(peticiones.length) : resultado);
                return Response.json({ choices: [{ message: { content: JSON.stringify(salida) } }] });
            },
        }),
    };
}

async function montarSeguimiento(t, resultado, campos = {}) {
    const client = new WhatsAppSimulado();
    const workers = workersSimulado(resultado);
    const control = await montar(t, client, null, workers.clasificar);
    const actual = async () => (await control.agenda()).repetitivos[0];
    control.avanzar(839);
    assert.equal((await control.buscar('Yo')).status, 200);
    const alta = await control.repetir('Pedir foto', { ...franjaFotos, enviarAlInicio: true, ...campos });
    assert.equal(alta.status, 201);
    if (campos.enviarAlInicio !== false) {
        assert.equal(alta.datos.regla.proximoEnvio, turno(840));
        control.avanzar(840);
        await hasta(async () => (await actual()).enviados === 1);
    }
    return { client, control, actual, peticiones: workers.peticiones };
}

test('acepta fotos a los minutos 4 y 5 y consulta a Gemma en el minuto 7', async t => {
    for (const caso of [
        { minuto: 4, siguiente: 864, estado: 'reiniciado', motivo: /Respuesta rápida/, llamadas: 0 },
        { minuto: 5, siguiente: 865, estado: 'reiniciado', motivo: /Respuesta rápida/, llamadas: 0 },
        { minuto: 7, siguiente: 867, estado: 'reiniciado', motivo: /Foto validada por IA/, llamadas: 1 },
        { minuto: 7, siguiente: 860, estado: 'mantenido', motivo: /medidor/, llamadas: 1, resultado: medicion },
    ]) {
        await t.test(`minuto ${caso.minuto}, ${caso.estado}`, async t => {
            const { client, control, actual, peticiones } = await montarSeguimiento(t, caso.resultado);
            assert.equal((await actual()).proximoEnvio, turno(860));
            control.avanzar(840 + caso.minuto);
            client.recibirFoto('respuesta');
            if (caso.llamadas) {
                assert.equal((await actual()).proximoEnvio, turno(860));
                assert.equal(peticiones.length, 0);
                control.avanzar(840 + caso.minuto, 15_000);
            }
            const regla = await hasta(async () => {
                const regla = await actual();
                return regla.resultadoFoto && regla;
            });
            assert.equal(regla.resultadoFoto.estado, caso.estado);
            assert.match(regla.resultadoFoto.motivo, caso.motivo);
            assert.equal(regla.proximoEnvio, turno(caso.siguiente));
            assert.equal(regla.enviados, 1);
            assert.equal(peticiones.length, caso.llamadas);
        });
    }
});

test('sin respuesta el segundo recordatorio abre una nueva ventana rápida con cero consultas', async t => {
    const { client, control, actual, peticiones } = await montarSeguimiento(t);
    control.avanzar(860);
    const regla = await hasta(async () => {
        const regla = await actual();
        return regla.enviados === 2 && regla;
    });
    assert.equal(regla.proximoEnvio, turno(880));
    assert.equal(regla.resultadoFoto, null);
    assert.deepEqual(peticiones, []);
    control.avanzar(864);
    client.recibirFoto('del-segundo-recordatorio');
    assert.equal((await actual()).proximoEnvio, turno(884));
    assert.equal((await actual()).enviados, 2);
    assert.equal((await actual()).resultadoFoto.motivo, 'Respuesta rápida');
    assert.deepEqual(peticiones, []);
});

test('abre la ventana al confirmar el envío y la conserva al recargar', async t => {
    const confirmacion = Promise.withResolvers();
    const client = new WhatsAppSimulado(() => confirmacion.promise);
    const workers = workersSimulado();
    const control = await montar(t, client, null, workers.clasificar);
    const actual = async () => (await control.agenda()).repetitivos[0];
    try {
        control.avanzar(839);
        await control.buscar('Yo');
        await control.repetir('Pedir foto', { ...franjaFotos, enviarAlInicio: true });
        control.avanzar(840);
        await hasta(async () => (await actual()).estado === 'enviando');
        control.avanzar(842, 1_000);
        confirmacion.resolve({ id: 'enviado' });
        await hasta(async () => (await actual()).enviados === 1);
        assert.equal((await actual()).proximoEnvio, turno(862) + 1_000);
        await control.detener();
        await control.iniciar();
        control.avanzar(847, 1_000);
        client.recibirFoto('desde-la-confirmacion');
        assert.equal((await actual()).resultadoFoto.motivo, 'Respuesta rápida');
        assert.equal((await actual()).proximoEnvio, turno(867) + 1_000);
        assert.equal((await actual()).enviados, 1);
        assert.deepEqual(workers.peticiones, []);
    } finally {
        confirmacion.resolve({ id: 'enviado' });
    }
});

test('agrupa 2, 3 y 4 fotos y videos en 15 segundos fijos desde el primer archivo', async t => {
    for (const [nombre, archivos, motivo, llamadas] of [
        ['2 fotos y un duplicado', ['foto-1', 'foto-1', 'foto-2'], /Foto validada por IA/, 1],
        ['3 fotos y un duplicado', ['foto-1', 'foto-2', 'foto-1', 'foto-3'], /Lote de 3 fotos/, 0],
        ['4 fotos', ['foto-1', 'foto-2', 'foto-3', 'foto-4'], /Lote de 3 fotos/, 0],
        ['foto y video', ['foto-1', 'video'], /Video recibido/, 0],
        ['video solo', ['video'], /Video recibido/, 0],
    ]) {
        await t.test(nombre, async t => {
            const { client, control, actual, peticiones } = await montarSeguimiento(t);
            const descargas = [];
            for (const [i, id] of archivos.entries()) {
                control.avanzar(847, i === archivos.length - 1 && i > 0 ? 14_000 : i * 1_000);
                client.recibirFoto(id, {
                    type: id === 'video' ? 'video' : 'image',
                    async downloadMedia() {
                        descargas.push(id);
                        return fotoSimulada;
                    },
                });
            }
            if (llamadas) {
                control.avanzar(847, 14_999);
                await esperar(30);
                assert.equal((await actual()).proximoEnvio, turno(860));
                assert.deepEqual(peticiones, []);
                assert.deepEqual(descargas, []);
                control.avanzar(847, 15_000);
            }
            const regla = await hasta(async () => {
                const regla = await actual();
                return regla.resultadoFoto && regla;
            });
            assert.match(regla.resultadoFoto.motivo, motivo);
            assert.equal(regla.resultadoFoto.recibidaEn, turno(847));
            assert.equal(regla.proximoEnvio, turno(867));
            assert.equal(regla.enviados, 1);
            assert.deepEqual(descargas, llamadas ? ['foto-1'] : []);
            assert.deepEqual(peticiones, llamadas ? [`data:image/jpeg;base64,${fotoSimulada.data}`] : []);
        });
    }
});

test('usa la respuesta rápida una vez por recordatorio, incluso al recargar dentro de la ventana', async t => {
    const { client, control, actual, peticiones } = await montarSeguimiento(t, medicion);
    control.avanzar(844);
    client.recibirFoto('primera');
    const primera = await actual();
    assert.equal(primera.proximoEnvio, turno(864));
    assert.equal(primera.resultadoFoto.motivo, 'Respuesta rápida');
    control.avanzar(844, 2_000);
    client.recibirFoto('primera');
    client.recibirFoto('otra-del-lote', { type: 'video' });
    assert.deepEqual(await actual(), primera);
    assert.deepEqual(peticiones, []);

    await control.detener();
    await control.iniciar();
    control.avanzar(844, 16_000);
    client.recibirFoto('fuera-del-lote');
    assert.deepEqual(await actual(), primera);
    control.avanzar(844, 31_000);
    const regla = await hasta(async () => {
        const regla = await actual();
        return regla.resultadoFoto?.id === 'fuera-del-lote' && regla;
    });
    assert.equal(regla.proximoEnvio, turno(864));
    assert.equal(regla.resultadoFoto.estado, 'mantenido');
    assert.equal(peticiones.length, 1);
});

test('reprograma el pedido de las 14:24 según el material espontáneo de las 14:15', async t => {
    const casos = [
        { nombre: 'video', fotos: 0, estado: 'reiniciado', siguiente: 875, llamadas: 0 },
        { nombre: 'tres fotos', fotos: 3, estado: 'reiniciado', siguiente: 875, llamadas: 0 },
    ];
    for (const fotos of [1, 2]) {
        casos.push(
            { nombre: `${fotos} foto(s), true`, fotos, estado: 'reiniciado', siguiente: 875, llamadas: 1 },
            { nombre: `${fotos} foto(s), false`, fotos, estado: 'mantenido', siguiente: 864, llamadas: 1, resultado: medicion },
            {
                nombre: `${fotos} foto(s), error`, fotos, estado: 'fallido', siguiente: 864, llamadas: 1,
                resultado() { throw new Error('Fallo simulado en Workers AI'); },
            },
        );
    }
    for (const { nombre, fotos, estado, siguiente, llamadas, resultado } of casos) {
        await t.test(nombre, async t => {
            const { client, control, actual, peticiones } = await montarSeguimiento(t, resultado, {
                remitenteId: contacto.id._serialized,
            });
            assert.equal((await actual()).proximoEnvio, turno(860));
            control.avanzar(844);
            client.recibirFoto('respuesta');
            assert.equal((await actual()).proximoEnvio, turno(864));
            assert.equal((await actual()).resultadoFoto.motivo, 'Respuesta rápida');
            assert.equal(peticiones.length, 0);

            control.avanzar(855);
            if (fotos === 0) client.recibirFoto('video', { type: 'video' });
            for (let i = 0; i < fotos; i += 1) {
                control.avanzar(855, i * 2_000);
                client.recibirFoto(`foto-${i}`);
            }
            if (llamadas) {
                assert.equal((await actual()).proximoEnvio, turno(864));
                assert.equal(peticiones.length, 0);
                control.avanzar(855, 15_000);
            }
            const regla = await hasta(async () => {
                const regla = await actual();
                return regla.resultadoFoto?.recibidaEn === turno(855) && regla;
            });
            assert.equal(regla.proximoEnvio, turno(siguiente));
            assert.equal(regla.enviados, 1);
            assert.equal(regla.resultadoFoto.estado, estado);
            assert.equal(peticiones.length, llamadas);
        });
    }
});

test('acepta dos lotes espontáneos consecutivos y descarta los ID repetidos', async t => {
    const { client, control, actual, peticiones } = await montarSeguimiento(t);
    control.avanzar(844);
    client.recibirFoto('respuesta');
    assert.equal((await actual()).proximoEnvio, turno(864));

    const ids = ['foto-1', 'foto-2', 'foto-3'];
    for (const [i, id] of ids.entries()) {
        control.avanzar(855, i * 1_000);
        client.recibirFoto(id);
    }
    const primera = await actual();
    assert.equal(primera.proximoEnvio, turno(875));
    assert.equal(primera.resultadoFoto.id, ids[0]);
    control.avanzar(855, 10_000);
    client.recibirFoto('video-del-mismo-lote', { type: 'video' });
    assert.deepEqual(await actual(), primera);

    control.avanzar(865);
    for (const id of ids) client.recibirFoto(id);
    client.recibirFoto('video-del-mismo-lote', { type: 'video' });
    control.avanzar(865, 15_000);
    await esperar(30);
    assert.deepEqual(await actual(), primera);
    assert.equal(peticiones.length, 0);

    control.avanzar(866);
    client.recibirFoto('nuevo-video', { type: 'video' });
    const segunda = await actual();
    assert.equal(segunda.proximoEnvio, turno(886));
    assert.equal(segunda.enviados, 1);
    assert.equal(segunda.resultadoFoto.id, 'nuevo-video');
    assert.equal(peticiones.length, 0);
});

test('el cierre de un lote anterior al nuevo envío descarta las fotos pendientes sin descargarlas', async t => {
    const { client, control, actual, peticiones } = await montarSeguimiento(t);
    let descargas = 0;
    control.avanzar(859, 50_000);
    client.recibirFoto('cerca-del-siguiente-envio', {
        async downloadMedia() {
            descargas += 1;
            return fotoSimulada;
        },
    });
    control.avanzar(860);
    await hasta(async () => (await actual()).enviados === 2);
    control.avanzar(860, 5_000);
    await esperar(30);
    assert.equal((await actual()).proximoEnvio, turno(880));
    assert.equal((await actual()).resultadoFoto, null);
    assert.equal(descargas, 0);
    assert.deepEqual(peticiones, []);
});

test('acepta la respuesta rápida a un nuevo pedido durante el cierre del lote anterior', async t => {
    const { client, control, actual, peticiones } = await montarSeguimiento(t);
    control.avanzar(859, 50_000);
    client.recibirFoto('anterior-al-pedido');
    control.avanzar(860);
    await hasta(async () => (await actual()).enviados === 2);

    control.avanzar(860, 1_000);
    client.recibirFoto('respuesta-al-nuevo-pedido');
    const regla = await actual();
    assert.equal(regla.proximoEnvio, turno(880) + 1_000);
    assert.equal(regla.resultadoFoto.id, 'respuesta-al-nuevo-pedido');
    assert.equal(regla.resultadoFoto.motivo, 'Respuesta rápida');
    control.avanzar(860, 5_000);
    await esperar(25);
    assert.deepEqual(await actual(), regla);
    assert.equal(peticiones.length, 0);
});

test('un video actualiza el próximo pedido aunque el planificador ya haya leído su turno', async t => {
    const enCurso = Promise.withResolvers();
    const envios = [];
    const client = new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        if (texto === 'Primer pedido') await enCurso.promise;
        return { id: 'confirmado' };
    });
    const workers = workersSimulado();
    const control = await montar(t, client, null, workers.clasificar);
    try {
        control.avanzar(839);
        await control.buscar('Yo');
        await control.repetir('Primer pedido', franjaFotos);
        const { regla: segunda } = (await control.repetir('Segundo pedido', franjaFotos)).datos;
        const actual = async () => (await control.agenda()).repetitivos.find(({ id }) => id === segunda.id);
        control.avanzar(860);
        await hasta(() => envios.length === 1);

        control.avanzar(860, 1_000);
        client.recibirFoto('video-recibido', { type: 'video' });
        assert.equal((await actual()).proximoEnvio, turno(880) + 1_000);
        enCurso.resolve();
        await hasta(async () => (await control.agenda()).repetitivoEnCurso === null);
        assert.deepEqual(envios, ['Primer pedido']);
        assert.equal((await actual()).enviados, 0);
        assert.equal(workers.peticiones.length, 0);
    } finally {
        enCurso.resolve();
    }
});

test('mantiene separados los lotes de dos remitentes en el mismo chat', async t => {
    const { client, control, actual, peticiones } = await montarSeguimiento(t, medicion);
    const descargas = [];
    control.avanzar(847);
    for (const [i, author] of [contacto.id._serialized, '000@lid', contacto.id._serialized, '000@lid'].entries()) {
        client.recibirFoto(`foto-${i}`, {
            author,
            async downloadMedia() {
                descargas.push(i);
                return fotoSimulada;
            },
        });
    }
    assert.equal((await actual()).resultadoFoto, null);
    control.avanzar(847, 15_000);
    await hasta(async () => peticiones.length === 2 && (await actual()).resultadoFoto?.estado === 'mantenido');
    assert.equal((await actual()).proximoEnvio, turno(860));
    assert.deepEqual(descargas, [0, 1]);
});

test('la ventana en cero y una franja sin recordatorio confirmado requieren validar la foto', async t => {
    for (const campos of [{ minutosFotoSinIA: 0 }, { enviarAlInicio: false }]) {
        await t.test(JSON.stringify(campos), async t => {
            const { client, control, actual, peticiones } = await montarSeguimiento(t, fotoValida, campos);
            control.avanzar(844);
            client.recibirFoto('necesita-validacion');
            assert.equal((await actual()).proximoEnvio, turno(860));
            control.avanzar(844, 15_000);
            await hasta(async () => (await actual()).resultadoFoto?.estado === 'reiniciado');
            assert.equal((await actual()).proximoEnvio, turno(864));
            assert.equal((await actual()).enviados, campos.enviarAlInicio === false ? 0 : 1);
            assert.equal(peticiones.length, 1);
        });
    }
});

test('valida, guarda y migra los minutos de la ventana por regla', async t => {
    const control = await montar(t, new WhatsAppSimulado());
    await control.buscar('Yo');
    for (const minutosFotoSinIA of [-1, 21, '5', null]) {
        assert.equal((await control.repetir('Inválida', { ...franjaFotos, minutosFotoSinIA })).status, 400);
    }
    const { regla } = (await control.repetir('Usa cinco minutos', franjaFotos)).datos;
    assert.equal(regla.minutosFotoSinIA, 5);
    const { regla: corta } = (await control.repetir('Intervalo corto', { ...franjaFotos, intervalo: 2 })).datos;
    assert.equal(corta.minutosFotoSinIA, 2);
    assert.equal((await control.configurarReinicioConFoto(regla.id, true, 21)).status, 400);
    assert.equal((await control.configurarReinicioConFoto(regla.id, true, 20)).datos.regla.minutosFotoSinIA, 20);
    assert.equal((await control.configurarReinicioConFoto(regla.id, true, 2.5)).datos.regla.minutosFotoSinIA, 2.5);
    assert.equal((await control.configurarReinicioConFoto(regla.id, true, 0)).datos.regla.minutosFotoSinIA, 0);

    await control.detener();
    const db = new DatabaseSync(control.databasePath);
    db.prepare('UPDATE repetitivos SET minutosFotoSinIA = NULL WHERE id = ?').run(corta.id);
    db.close();
    await control.iniciar();
    const { repetitivos } = await control.agenda();
    assert.deepEqual(repetitivos.map(r => [r.id, r.minutosFotoSinIA]), [[corta.id, 2], [regla.id, 0]]);
});

test('omite las 12:00, confirma un solo envío a las 13:00 y sigue cada 20 minutos', async t => {
    const confirmacion = Promise.withResolvers();
    const envios = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        if (envios.length === 2) await confirmacion.promise;
        return { id: 'confirmado' };
    }));
    const actual = async () => (await control.agenda()).repetitivos[0];
    try {
        await control.buscar('Yo');
        control.avanzar(699);
        const { status, datos: { regla } } = await control.repetir('Almuerzo', {
            inicio: '11:20', pausarPorAlmuerzo: true,
        });
        assert.equal(status, 201);
        assert.deepEqual([regla.enviarAlInicio, regla.inicioAlmuerzo, regla.finAlmuerzo, regla.proximoEnvio],
            [0, '12:00', '13:00', turno(700)]);
        control.avanzar(700);
        const antes = await hasta(async () => {
            const regla = await actual();
            return regla.enviados === 1 && regla;
        });
        assert.equal(antes.proximoEnvio, turno(780));

        for (const minuto of [720, 740, 760, 779]) {
            control.avanzar(minuto);
            await esperar(35);
            assert.equal((await actual()).proximoEnvio, turno(780));
            assert.equal((await actual()).enviados, 1);
            assert.equal(envios.length, 1);
        }

        control.avanzar(780);
        await hasta(() => envios.length === 2);
        assert.equal((await actual()).enviados, 1);
        confirmacion.resolve();
        await hasta(async () => (await actual()).enviados === 2);
        assert.equal((await actual()).proximoEnvio, turno(800));

        control.avanzar(799);
        await esperar(35);
        assert.equal(envios.length, 2);
        control.avanzar(800);
        await hasta(async () => (await actual()).enviados === 3);
        assert.equal((await actual()).proximoEnvio, turno(820));
        assert.deepEqual(envios, ['Almuerzo', 'Almuerzo', 'Almuerzo']);
    } finally {
        confirmacion.resolve();
    }
});

test('valida las horas y mantiene una pausa personalizada después de reiniciar el panel', async t => {
    const envios = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        return { id: 'confirmado' };
    }));
    const actual = async () => (await control.agenda()).repetitivos[0];
    await control.buscar('Yo');
    for (const [inicioAlmuerzo, finAlmuerzo] of [['12:00', '12:00'], ['23:00', '01:00'], ['12:00', '24:00'], ['', '13:00']]) {
        const { status, datos } = await control.repetir('Inválido', { pausarPorAlmuerzo: true, inicioAlmuerzo, finAlmuerzo });
        assert.equal(status, 400);
        assert.match(datos.error, /fin del almuerzo posterior/);
    }
    assert.equal((await control.repetir('Inválido', { pausarPorAlmuerzo: 'true' })).status, 400);

    control.avanzar(730);
    const campos = { inicio: '12:10', fin: '13:35', pausarPorAlmuerzo: true, inicioAlmuerzo: '12:10', finAlmuerzo: '12:55' };
    const { status, datos: { regla } } = await control.repetir('Pausa personalizada', campos);
    assert.equal(status, 201);
    assert.deepEqual([regla.pausarPorAlmuerzo, regla.inicioAlmuerzo, regla.finAlmuerzo, regla.proximoEnvio],
        [1, '12:10', '12:55', turno(775)]);
    await control.detener();
    control.avanzar(750);
    await control.iniciar();
    assert.deepEqual(await actual(), regla);

    control.avanzar(775);
    await hasta(async () => (await actual()).enviados === 1);
    assert.equal((await actual()).proximoEnvio, turno(795));
    await esperar(35);
    assert.deepEqual(envios, ['Pausa personalizada']);

    await control.detener();
    control.avanzar(1440 + 775, 1);
    await control.iniciar();
    assert.equal((await actual()).proximoEnvio, turno(1440 + 795));
    control.avanzar(1440 + 795);
    await hasta(async () => (await actual()).enviados === 2);
    assert.deepEqual(envios, ['Pausa personalizada', 'Pausa personalizada']);
});

test('al terminar el almuerzo respeta los cierres de franja y ambas acciones de detener', async t => {
    const envios = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        return { id: 'confirmado' };
    }));
    const obtener = async id => (await control.agenda()).repetitivos.find(regla => regla.id === id);
    await control.buscar('Yo');
    control.avanzar(710);
    const { regla: individual } = (await control.repetir('Detener', { pausarPorAlmuerzo: true })).datos;
    const { regla: todas } = (await control.repetir('Detener todos', { pausarPorAlmuerzo: true })).datos;
    control.avanzar(725);
    assert.equal((await control.detenerRegla(individual.id)).datos.regla.estado, 'detenido');
    assert.deepEqual((await control.detenerTodas()).datos.ids, [todas.id]);

    for (const fin of ['11:50', '12:45']) {
        const { regla } = (await control.repetir(`Cierra a las ${fin}`, {
            inicio: '11:20', fin, pausarPorAlmuerzo: true,
        })).datos;
        assert.equal(regla.proximoEnvio, turno(1440 + 700));
    }
    const { regla: alCierre } = (await control.repetir('Reanuda al cierre', {
        inicio: '12:50', fin: '13:00', intervalo: 20, pausarPorAlmuerzo: true,
    })).datos;
    assert.equal(alCierre.proximoEnvio, turno(780));

    control.avanzar(780);
    await hasta(async () => (await obtener(alCierre.id)).enviados === 1);
    assert.equal((await obtener(alCierre.id)).proximoEnvio, turno(1440 + 780));
    await esperar(35);
    assert.deepEqual(envios, ['Reanuda al cierre']);
    for (const { id } of [individual, todas]) {
        const detenida = await obtener(id);
        assert.deepEqual([detenida.estado, detenida.proximoEnvio, detenida.enviados], ['detenido', null, 0]);
    }
});

test('el reinicio manual y una foto válida durante la pausa conservan los turnos de reanudación', async t => {
    const envios = [];
    const client = new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        return { id: 'confirmado' };
    });
    const control = await montar(t, client, null, async () => fotoValida);
    const actual = async () => (await control.agenda()).repetitivos[0];
    await control.buscar('Yo');
    control.avanzar(710);
    const { regla } = (await control.repetir('Con foto', { pausarPorAlmuerzo: true, reiniciarConFoto: true })).datos;
    assert.equal(regla.proximoEnvio, turno(780));
    const antesDeLaPausa = await control.reiniciarIntervalo(regla.id);
    assert.equal(antesDeLaPausa.status, 200);
    assert.equal(antesDeLaPausa.datos.regla.proximoEnvio, turno(780));

    control.avanzar(730);
    const manual = await control.reiniciarIntervalo(regla.id);
    assert.equal(manual.status, 409);
    assert.match(manual.datos.error, /pausa por almuerzo/);
    client.recibirFoto('durante-el-almuerzo');
    await hasta(async () => (await actual()).resultadoFoto);
    const conFoto = await actual();
    assert.equal(conFoto.resultadoFoto.estado, 'mantenido');
    assert.match(conFoto.resultadoFoto.motivo, /pausa por almuerzo/);
    assert.equal(conFoto.reiniciadoEn, turno(710));
    assert.equal(conFoto.proximoEnvio, turno(780));

    control.avanzar(750);
    await esperar(35);
    assert.deepEqual(envios, []);
    control.avanzar(780);
    await hasta(async () => (await actual()).enviados === 1);
    assert.equal((await actual()).proximoEnvio, turno(800));
    assert.deepEqual(envios, ['Con foto']);
});

test('omite un turno si WhatsApp termina de verificar la conexión al comenzar el almuerzo', async t => {
    const verificacion = Promise.withResolvers();
    const envios = [];
    const client = new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        return { id: 'confirmado' };
    });
    const control = await montar(t, client);
    const actual = async () => (await control.agenda()).repetitivos[0];
    try {
        await control.buscar('Yo');
        control.avanzar(718);
        await control.repetir('Cruza el inicio de la pausa', { inicio: '11:39', pausarPorAlmuerzo: true });
        t.mock.method(client, 'getState', () => verificacion.promise);
        control.avanzar(719, 59_500);
        await hasta(async () => (await actual()).estado === 'enviando');
        control.avanzar(720);
        verificacion.resolve('CONNECTED');
        await hasta(async () => (await actual()).proximoEnvio === turno(780));
        assert.deepEqual(envios, []);
        assert.equal((await actual()).enviados, 0);
        control.avanzar(780);
        await hasta(async () => (await actual()).enviados === 1);
        assert.deepEqual(envios, ['Cruza el inicio de la pausa']);
    } finally {
        verificacion.resolve('CONNECTED');
    }
});

test('una foto reinicia dos reglas a las 14:35 con un solo análisis y cancela el envío de las 14:20', async t => {
    const envios = [];
    const respuesta = Promise.withResolvers();
    const client = new WhatsAppSimulado(async (_id, texto) => {
        envios.push(texto);
        return { id: 'confirmado' };
    });
    let analisis = 0;
    let descargas = 0;
    const control = await montar(t, client, null, async imagen => {
        assert.deepEqual(imagen, fotoSimulada);
        analisis += 1;
        return respuesta.promise;
    });
    control.avanzar(850);
    await control.buscar('Yo');
    const { regla } = (await control.repetir('Primera regla', { ...franjaFotos, reiniciarConFoto: undefined })).datos;
    assert.equal(regla.reiniciarConFoto, 0);
    assert.equal((await control.configurarReinicioConFoto(regla.id, 'true')).status, 400);
    assert.equal((await control.configurarReinicioConFoto(regla.id, true)).datos.regla.reiniciarConFoto, 1);
    await control.repetir('Segunda regla', franjaFotos);
    assert.ok((await control.agenda()).repetitivos.every(r => r.proximoEnvio === turno(860)));

    control.avanzar(855);
    const recibir = () => client.recibirFoto('foto-campo', {
        async downloadMedia() {
            descargas += 1;
            return fotoSimulada;
        },
    });
    recibir();
    recibir();
    control.avanzar(855, 15_000);
    await hasta(() => analisis === 1);
    control.avanzar(856);
    respuesta.resolve(fotoValida);
    await hasta(async () => (await control.agenda()).repetitivos.every(r => r.resultadoFoto?.estado === 'reiniciado'));

    await control.detener();
    await control.iniciar();
    client.cambiarEstado('TIMEOUT');
    client.cambiarEstado('CONNECTED');
    recibir();
    control.avanzar(860);
    await esperar(45);
    assert.equal(analisis, 1);
    assert.equal(descargas, 1);
    assert.deepEqual(envios, []);
    for (const actual of (await control.agenda()).repetitivos) {
        assert.equal(actual.reiniciarConFoto, 1);
        assert.equal(actual.proximoEnvio, turno(875));
        assert.equal(actual.enviados, 0);
        assert.deepEqual(actual.resultadoFoto, {
            id: 'foto-campo', recibidaEn: turno(855), estado: 'reiniciado', motivo: `Foto validada por IA. ${fotoValida.motivo}`,
        });
    }

    control.avanzar(875);
    await hasta(async () => (await control.agenda()).repetitivos.every(r => r.enviados === 1));
    assert.deepEqual(envios, ['Primera regla', 'Segunda regla']);
});

test('descarga únicamente imágenes entrantes del chat, remitente y franja habilitados; una medición mantiene el horario', async t => {
    const client = new WhatsAppSimulado();
    let descargas = 0;
    let analisis = 0;
    const control = await montar(t, client, null, async () => {
        analisis += 1;
        return medicion;
    });
    const recibir = (id, cambios) => client.recibirFoto(id, {
        async downloadMedia() {
            descargas += 1;
            return fotoSimulada;
        },
        ...cambios,
    });

    await control.buscar('Yo');
    const { regla } = (await control.repetir('Pedir foto', { ...franjaFotos, remitenteId: contacto.id._serialized })).datos;
    control.avanzar(839);
    recibir('fuera-de-franja');
    control.avanzar(855);
    recibir('propia', { fromMe: true });
    recibir('fuera-de-franja');
    recibir('otro-chat', { from: tecnicos.id._serialized });
    recibir('otro-remitente', { author: '000@lid' });
    recibir('texto', { type: 'chat' });
    await control.configurarReinicioConFoto(regla.id, false);
    recibir('opcion-desactivada');
    await control.configurarReinicioConFoto(regla.id, true);
    recibir('medicion');
    control.avanzar(855, 15_000);

    const actual = await hasta(async () => {
        const [actual] = (await control.agenda()).repetitivos;
        return actual.resultadoFoto && actual;
    });
    assert.equal(descargas, 1);
    assert.equal(analisis, 1);
    assert.equal(actual.proximoEnvio, turno(860));
    assert.equal(actual.enviados, 0);
    assert.deepEqual(actual.resultadoFoto, {
        id: 'medicion', recibidaEn: turno(855), estado: 'mantenido', motivo: medicion.motivo,
    });
    control.avanzar(860);
    await hasta(async () => (await control.agenda()).repetitivos[0].enviados === 1);
});

test('una respuesta truncada y un HTTP 429 mantienen el horario con una petición por lote', async t => {
    const solicitudes = [];
    const aviso = t.mock.method(console, 'warn', () => {});
    const ray = '230b030023ae2822-EZE';
    const env = {
        CLOUDFLARE_ACCOUNT_ID: 'cuenta-simulada', CLOUDFLARE_API_TOKEN: 'token-simulado',
        CLOUDFLARE_VISION_MODEL: '@cf/google/gemma-4-26b-a4b-it',
    };
    const client = new WhatsAppSimulado();
    let respuesta = () => Response.json({
        choices: [{ finish_reason: 'length', message: { content: '' } }],
        usage: { completion_tokens: 512 },
    }, { headers: { 'cf-ray': ray } });
    const control = await montar(t, client, null, imagen => clasificarFoto(imagen, {
        env, fetchImpl: async (_url, opciones) => {
            solicitudes.push(JSON.parse(opciones.body));
            return respuesta();
        },
    }));
    await control.buscar('Yo');
    await control.repetir('Pedir foto', franjaFotos);
    control.avanzar(855);
    client.recibirFoto('truncada');
    control.avanzar(855, 15_000);

    async function verificarFallo(id, motivo) {
        const actual = await hasta(async () => {
            const [actual] = (await control.agenda()).repetitivos;
            return actual.resultadoFoto?.id === id && actual;
        });
        assert.equal(actual.resultadoFoto.estado, 'fallido');
        assert.match(actual.resultadoFoto.motivo, motivo);
        assert.equal(actual.proximoEnvio, turno(860));
        assert.equal(actual.enviados, 0);
    }

    const diagnostico = new RegExp(`cf-ray ${ray}, completion_tokens=512.*finish_reason=length`);
    await verificarFallo('truncada', diagnostico);
    assert.equal(solicitudes.length, 1);
    assert.equal(solicitudes[0].max_completion_tokens, 512);
    assert.deepEqual(solicitudes[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(aviso.mock.callCount(), 1);
    assert.equal(aviso.mock.calls[0].arguments[0], 'Análisis fallido.');
    assert.match(aviso.mock.calls[0].arguments[1], diagnostico);
    respuesta = () => Response.json({}, { status: 429 });
    client.recibirFoto('limite');
    control.avanzar(855, 30_000);
    await verificarFallo('limite', /HTTP 429/);
    assert.equal(solicitudes.length, 2);
    delete env.CLOUDFLARE_API_TOKEN;
    client.recibirFoto('sin-credenciales');
    control.avanzar(855, 45_000);
    await verificarFallo('sin-credenciales', /CLOUDFLARE_API_TOKEN/);
    assert.equal(solicitudes.length, 2);
    control.avanzar(860);
    await hasta(async () => (await control.agenda()).repetitivos[0].enviados === 1);
});

test('un análisis pendiente se descarta cuando cambia el ciclo o la configuración', async t => {
    for (const caso of ['detener', 'reanudar', 'desactivar', 'manual', 'envío', 'almuerzo', 'cierre']) {
        await t.test(caso, async t => {
            const lenta = Promise.withResolvers();
            const client = new WhatsAppSimulado();
            const workers = workersSimulado(lenta.promise);
            const control = await montar(t, client, null, workers.clasificar);
            const actual = async () => (await control.agenda()).repetitivos[0];
            await control.buscar('Yo');
            const pausa = caso === 'almuerzo'
                ? { pausarPorAlmuerzo: true, inicioAlmuerzo: '14:17', finAlmuerzo: '14:40' } : {};
            // La próxima franja ya está programada, por lo que el cierre solo invalida el análisis.
            const cierre = caso === 'cierre' ? { fin: '14:59' } : {};
            if (caso === 'cierre') control.avanzar(890);
            const { regla } = (await control.repetir('Pedir foto', { ...franjaFotos, ...pausa, ...cierre })).datos;
            const minuto = caso === 'cierre' ? 898 : 855;
            control.avanzar(minuto);
            client.recibirFoto('lenta');
            control.avanzar(minuto, 15_000);
            await hasta(() => workers.peticiones.length === 1);
            if (caso === 'cierre') control.avanzar(899, 1);
            else control.avanzar(857);
            if (caso === 'detener' || caso === 'reanudar') await control.detenerRegla(regla.id);
            if (caso === 'reanudar') await control.reanudarRegla(regla.id);
            if (caso === 'desactivar') await control.configurarReinicioConFoto(regla.id, false);
            if (caso === 'manual') await control.reiniciarIntervalo(regla.id);
            if (caso === 'envío') {
                control.avanzar(860);
                await hasta(async () => (await actual()).enviados === 1);
            }
            const anterior = await actual();
            if (caso === 'envío') assert.equal(anterior.proximoEnvio, turno(880));
            if (caso === 'cierre') assert.equal(anterior.proximoEnvio, turno(1440 + 860));
            lenta.resolve(fotoValida);
            await esperar(25);
            assert.deepEqual(await actual(), anterior);
            assert.equal(workers.peticiones.length, 1);
        });
    }
});

test('un resultado tardío conserva el reinicio del lote espontáneo más reciente', async t => {
    const lenta = Promise.withResolvers();
    const { client, control, actual, peticiones } = await montarSeguimiento(t, lenta.promise);
    control.avanzar(844);
    client.recibirFoto('respuesta');
    assert.equal((await actual()).proximoEnvio, turno(864));
    control.avanzar(855);
    client.recibirFoto('lenta');
    control.avanzar(855, 15_000);
    await hasta(() => peticiones.length === 1);

    control.avanzar(857);
    client.recibirFoto('video-reciente', { type: 'video' });
    const reciente = await actual();
    assert.equal(reciente.proximoEnvio, turno(877));
    assert.equal(reciente.enviados, 1);
    assert.equal(reciente.resultadoFoto.id, 'video-reciente');
    lenta.resolve(fotoValida);
    await esperar(25);
    assert.deepEqual(await actual(), reciente);
    assert.equal(peticiones.length, 1);
});

test('un lote más reciente sigue vigente mientras se valida un lote anterior', async t => {
    const primera = Promise.withResolvers();
    const segunda = Promise.withResolvers();
    const { client, control, actual, peticiones } = await montarSeguimiento(t, llamada => (
        llamada === 1 ? primera.promise : segunda.promise
    ));
    control.avanzar(844);
    client.recibirFoto('respuesta');
    control.avanzar(855);
    client.recibirFoto('primera');
    control.avanzar(855, 15_000);
    await hasta(() => peticiones.length === 1);
    control.avanzar(856);
    client.recibirFoto('segunda');
    control.avanzar(856, 15_000);
    await hasta(() => peticiones.length === 2);

    primera.resolve(fotoValida);
    await hasta(async () => (await actual()).proximoEnvio === turno(875));
    segunda.resolve(fotoValida);
    const reciente = await hasta(async () => {
        const regla = await actual();
        return regla.resultadoFoto?.id === 'segunda' && regla;
    });
    assert.equal(reciente.proximoEnvio, turno(876));
    assert.equal(reciente.enviados, 1);
    assert.equal(peticiones.length, 2);
});

test('una confirmación demorada mantiene el siguiente turno incluso si llega en el minuto del cierre', async t => {
    const { promise, resolve } = Promise.withResolvers();
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        if (llamadas.length === 1) await promise;
        return { id: 'confirmado' };
    }));
    try {
        await control.buscar('Yo');
        await control.repetir('Con demora', { inicio: '14:20' });
        control.avanzar(880);
        await hasta(() => llamadas.length === 1);
        control.avanzar(900.5);
        assert.equal((await control.agenda()).repetitivos[0].enviados, 0);
        resolve();
        const regla = await hasta(async () => (await control.agenda()).repetitivos.find(r => r.enviados === 2));
        assert.equal(regla.proximoEnvio, turno(1440 + 880));
    } finally {
        resolve();
    }
});

test('elimina filas y vacía cada lista sin tocar las demás, y persiste los borrados al reiniciar', async t => {
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        return { id: 'confirmado' };
    }));
    await control.buscar('Yo');

    for (const texto of ['Historial A', 'Historial B']) await control.programar(texto, '00:01');
    for (const texto of ['Pendiente A', 'Pendiente B']) await control.programar(texto, '08:20');
    for (const texto of ['Regla A', 'Regla B']) await control.repetir(texto);
    control.avanzar(1);
    await hasta(async () => (await control.agenda()).enviados.length === 2);
    const listas = ['programados', 'enviados', 'repetitivos'];
    const instantanea = async () => {
        const agenda = await control.agenda();
        return Object.fromEntries(listas.map(lista => [lista, agenda[lista].map(({ id }) => id)]));
    };
    const esperado = await instantanea();
    assert.equal((await control.eliminar('programados', esperado.enviados[0])).status, 404);
    const [primeraRegla, segundaRegla] = esperado.repetitivos;
    assert.equal((await control.eliminar('repetitivos', primeraRegla)).status, 409);
    await control.detenerRegla(primeraRegla);
    const bloqueado = await control.vaciar('repetitivos', esperado.repetitivos);
    assert.equal(bloqueado.status, 409);
    assert.match(bloqueado.datos.error, /Detené los mensajes repetitivos activos/);
    assert.deepEqual(await instantanea(), esperado);

    for (const lista of listas) {
        const id = esperado[lista].shift();
        const resultado = await control.eliminar(lista, id);
        assert.deepEqual(resultado, { status: 200, datos: { ids: [id], enCurso: false } });
        assert.deepEqual(await instantanea(), esperado);
    }

    const seleccionAnterior = [...esperado.programados];
    const { mensaje } = (await control.programar('Agregado durante la confirmación', '08:20')).datos;
    esperado.programados.unshift(mensaje.id);
    assert.equal((await control.vaciar('programados', seleccionAnterior)).status, 409);
    assert.deepEqual(await instantanea(), esperado);

    await control.detenerRegla(segundaRegla);
    for (const lista of listas) {
        assert.equal((await control.vaciar(lista, esperado[lista])).status, 200);
        esperado[lista] = [];
        assert.deepEqual(await instantanea(), esperado);
    }

    await control.detener();
    await control.iniciar();
    control.avanzar(500);
    await esperar(45);
    assert.deepEqual(await instantanea(), esperado);
    assert.deepEqual(llamadas, ['Historial A', 'Historial B']);
});

test('protege un repetitivo en pleno envío hasta detenerlo y avisa si se borra un envío en curso', async t => {
    const puntual = Promise.withResolvers();
    const repetitivo = Promise.withResolvers();
    const llamadas = [];
    const control = await montar(t, new WhatsAppSimulado(async (_id, texto) => {
        llamadas.push(texto);
        if (texto === 'Puntual') await puntual.promise;
        if (texto === 'Repetitivo') await repetitivo.promise;
        return { id: 'confirmado' };
    }));
    try {
        await control.buscar('Yo');
        const { mensaje } = (await control.programar('Puntual', '00:01')).datos;
        const { regla } = (await control.repetir('Repetitivo')).datos;
        control.avanzar(1);
        await hasta(() => llamadas.includes('Puntual'));
        assert.equal((await control.eliminar('programados', mensaje.id)).datos.enCurso, true);
        const reemplazo = (await control.programar('Otro mensaje', '00:02')).datos.mensaje;
        assert.notEqual(reemplazo.id, mensaje.id);
        puntual.resolve();
        control.avanzar(2);
        await hasta(async () => (await control.agenda()).enviados.length === 1);
        assert.deepEqual((await control.agenda()).enviados.map(m => m.texto), ['Otro mensaje']);

        control.avanzar(500);
        await hasta(() => llamadas.includes('Repetitivo'));
        assert.equal((await control.eliminar('repetitivos', regla.id)).status, 409);
        assert.equal((await control.vaciar('repetitivos', [regla.id])).status, 409);
        assert.equal((await control.agenda()).repetitivos[0].estado, 'enviando');
        await control.detenerRegla(regla.id);
        assert.equal((await control.vaciar('repetitivos', [regla.id])).datos.enCurso, true);
        repetitivo.resolve();
        await control.detener();
        await control.iniciar();
        control.avanzar(520);
        await esperar(45);
        assert.deepEqual((await control.agenda()).repetitivos, []);
        assert.deepEqual(llamadas, ['Puntual', 'Otro mensaje', 'Repetitivo']);
    } finally {
        puntual.resolve();
        repetitivo.resolve();
    }
});
