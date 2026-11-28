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
    constructor(enviar = async () => ({ id: 'confirmado' }), chats = [yo, tecnicos]) {
        super();
        this.estado = 'CONNECTED';
        this.chats = chats;
        this.enviar = enviar;
    }

    async initialize() {
        if (this.estado === 'CONNECTED') this.emit('ready');
    }

    async getChats() {
        return this.chats;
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
    assert.equal((await control.repetir('Turno justo al cierre', { inicio: '14:20', intervalo: 40 })).datos.regla.proximoEnvio, turno(900));
    const franjaCorta = await control.repetir('Franja demasiado corta', { inicio: '14:20', intervalo: 41 });
    assert.equal(franjaCorta.status, 400);
    assert.match(franjaCorta.datos.error, /superar la duración de la franja/);
    control.avanzar(901);
    assert.equal((await control.repetir('Creada después del cierre', { inicio: '14:20' })).datos.regla.proximoEnvio, turno(1440 + 880));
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
    assert.deepEqual((await control.agenda()).repetitivos.map(r => [r.estado, r.proximoEnvio, r.enviados]), [
        ['sin_horario', null, 1], ['activo', turno(1440 + 880), 5],
        ['activo', turno(900), 4], ['activo', turno(880), 3],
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
