const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: esperar } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { iniciarPanel } = require('../app');

const inicio = Date.parse('2030-01-01T00:00:00-03:00');
const turno = minutos => inicio + minutos * 60_000;
const yo = { id: { _serialized: '123@g.us' }, name: 'Yo', isGroup: true };
const tecnicos = { id: { _serialized: '456@g.us' }, name: 'Técnicos', isGroup: true };
const contacto = { id: { _serialized: '789@c.us' }, name: 'Técnicos', isGroup: false };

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
}

async function montar(t, client, preparar) {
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
            client, databasePath, port: 0, now: () => instante, pollInterval: 15,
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
        avanzar(minuto) {
            instante = turno(minuto);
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
    assert.deepEqual((await control.agenda()).repetitivos.map(r => [r.estado, r.proximoEnvio, r.enviados, r.enviarAlInicio]), [
        ['sin_horario', null, 1, 0], ['activo', turno(1440 + 880), 5, 0],
        ['activo', turno(900), 4, 0], ['activo', turno(880), 3, 0],
    ]);
    control.avanzar(880);
    await hasta(async () => (await control.agenda()).repetitivos.some(r => r.texto === 'Inicio antiguo' && r.enviados === 4));
    assert.deepEqual(llamadas, ['Inicio antiguo']);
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
