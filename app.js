const { mkdirSync } = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');
const express = require('express');
const { Client, LocalAuth, WAState } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { openAgenda, avisoDesconexion } = require('./agenda');
const { minutosDelDia, parsearHorario } = require('./horario.mjs');

const normalizarNombre = nombre => nombre.trim().toLocaleLowerCase('es-AR');
const esId = id => Number.isSafeInteger(id) && id > 0;

function conectarWhatsApp(client, now) {
    let conexion = 'Conectando con WhatsApp…';
    let conectadoDesde = null;
    let cargado = false;

    function actualizar(estado, mensaje) {
        conectadoDesde = estado ? conectadoDesde ?? now() : null;
        conexion = mensaje;
    }

    const eventos = {
        qr(qr) {
            actualizar(false, 'Escaneá el código QR en la terminal para vincular WhatsApp.');
            qrcode.generate(qr, { small: true });
        },
        loading_screen(porcentaje) {
            console.log(`Carga de WhatsApp: ${porcentaje}%`);
        },
        authenticated() {
            console.log('Sesión de WhatsApp autenticada.');
        },
        ready() {
            cargado = true;
            actualizar(true, 'WhatsApp conectado');
            console.log(conexion);
        },
        change_state(estado) {
            if (!cargado) return;
            const conectado = estado === WAState.CONNECTED;
            actualizar(conectado, conectado ? 'WhatsApp conectado' : 'WhatsApp desconectado');
        },
        disconnected(motivo) {
            cargado = false;
            actualizar(false, 'WhatsApp desconectado');
            console.error('WhatsApp desconectado:', motivo);
        },
        auth_failure(motivo) {
            actualizar(false, 'No se pudo autenticar WhatsApp. Revisá la terminal.');
            console.error('Error de autenticación:', motivo);
        },
    };
    for (const [evento, manejar] of Object.entries(eventos)) client.on(evento, manejar);

    async function estaConectado() {
        return conectadoDesde !== null && await client.getState() === WAState.CONNECTED && conectadoDesde !== null;
    }

    async function buscarChats(coincide) {
        const noDisponible = () => ({
            error: {
                estado: 'desconectado',
                detalle: conectadoDesde === null ? conexion : 'WhatsApp todavía no está listo para verificar el destinatario.',
            },
        });
        try {
            if (!await estaConectado()) return noDisponible();
            const conexionAlBuscar = conectadoDesde;
            const chats = await client.getChats();
            if (conectadoDesde !== conexionAlBuscar) return noDisponible();
            const candidatos = [];
            for (const chat of chats) {
                const id = chat.id?._serialized;
                if (typeof id !== 'string' || typeof chat.name !== 'string') continue;
                if (!chat.isGroup && !/@(?:c\.us|lid|s\.whatsapp\.net)$/.test(id)) continue;
                if (!coincide(chat)) continue;
                candidatos.push({
                    id,
                    nombre: chat.name.trim(),
                    tipo: chat.isGroup ? 'grupo' : 'contacto',
                    actividad: Number.isFinite(chat.timestamp) && chat.timestamp > 0 ? chat.timestamp * 1000 : null,
                    participantes: chat.groupMetadata?.participants?.length,
                });
            }
            return { candidatos };
        } catch (error) {
            if (conectadoDesde === null) return noDisponible();
            console.error('Error al consultar los chats de WhatsApp:', error);
            return { error: { estado: 'error', detalle: 'No se pudieron consultar los chats de WhatsApp. Volvé a intentar.' } };
        }
    }

    return {
        get conexion() {
            return { listo: conectadoDesde !== null, mensaje: conexion };
        },
        get conectadoDesde() {
            return conectadoDesde;
        },
        async iniciar() {
            try {
                await client.initialize();
            } catch (error) {
                actualizar(false, 'No se pudo iniciar WhatsApp. Revisá la terminal.');
                console.error('Error al iniciar WhatsApp:', error);
            }
        },
        buscar(nombre) {
            const buscado = normalizarNombre(nombre);
            return buscarChats(chat => normalizarNombre(chat.name) === buscado);
        },
        async resolverYo() {
            const { candidatos, error } = await buscarChats(chat => chat.isGroup && chat.name === 'Yo');
            if (error) {
                if (error.estado === 'desconectado') error.detalle = avisoDesconexion;
                return { error };
            }
            if (candidatos.length === 1) return { id: candidatos[0].id };
            const detalle = candidatos.length === 0
                ? 'No se encontró el grupo con el nombre exacto “Yo”.'
                : 'Hay más de un grupo con el nombre exacto “Yo”.';
            return { error: { estado: 'error', detalle } };
        },
        async enviar(id, texto, horario) {
            try {
                if (!await estaConectado() || (horario !== undefined && conectadoDesde > horario)) {
                    return { estado: 'desconectado', detalle: avisoDesconexion };
                }
                const mensaje = await client.sendMessage(id, texto, { waitUntilMsgSent: true });
                if (!mensaje) {
                    return { estado: 'error', detalle: 'WhatsApp no devolvió una confirmación del envío.' };
                }
                return null;
            } catch (error) {
                console.error('Error de WhatsApp:', error);
                return { estado: 'error', detalle: 'No se pudo confirmar el envío. Revisá el chat y la terminal.' };
            }
        },
        cerrar() {
            for (const [evento, manejar] of Object.entries(eventos)) client.off(evento, manejar);
        },
    };
}

async function iniciarPanel({
    client,
    databasePath = path.join(__dirname, '.data', 'agenda.sqlite'),
    host = '127.0.0.1',
    port = 3000,
    now = Date.now,
    pollInterval = 1000,
}) {
    const app = express();
    const server = createServer(app);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            resolve();
        });
    });

    // Only recover the agenda after acquiring the panel's listening port.
    let agenda;
    try {
        mkdirSync(path.dirname(databasePath), { recursive: true });
        agenda = openAgenda(databasePath, now);
    } catch (error) {
        server.close();
        throw error;
    }
    const whatsapp = conectarWhatsApp(client, now);
    app.disable('x-powered-by');
    app.use('/api', (_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    app.get('/api/mensajes', (_req, res) => {
        res.json({ ...agenda.listar(), conexion: whatsapp.conexion });
    });
    const errorBorradoActivo = { error: 'Detené los mensajes repetitivos activos antes de eliminarlos.' };
    for (const lista of ['programados', 'enviados', 'repetitivos']) {
        app.delete(`/api/${lista}/:id`, (req, res) => {
            const id = Number(req.params.id);
            const resultado = esId(id) && agenda.eliminar(lista, id);
            if (resultado?.bloqueado) return res.status(409).json(errorBorradoActivo);
            if (!resultado || resultado.ids.length === 0) {
                return res.status(404).json({ error: 'El elemento ya no está en esta lista.' });
            }
            res.json(resultado);
        });
        app.delete(`/api/${lista}`, express.json(), (req, res) => {
            const { ids } = req.body ?? {};
            if (!Array.isArray(ids) || ids.length === 0 || !ids.every(esId)) {
                return res.status(400).json({ error: 'La selección para vaciar la lista es inválida.' });
            }
            const resultado = agenda.eliminar(lista, new Set(ids));
            if (resultado?.bloqueado) return res.status(409).json(errorBorradoActivo);
            if (!resultado) {
                return res.status(409).json({ error: 'La lista cambió. Cerrá esta confirmación y volvé a revisar la lista.' });
            }
            res.json(resultado);
        });
    }
    app.post('/api/destinatarios', express.json(), async (req, res) => {
        const { nombre, id } = req.body ?? {};
        if (typeof nombre !== 'string' || !nombre.trim() || (id !== undefined && typeof id !== 'string')) {
            return res.status(400).json({ error: 'Escribí el nombre del grupo o contacto.' });
        }
        const { candidatos, error } = await whatsapp.buscar(nombre);
        if (error) return res.status(503).json({ error: error.detalle });
        if (!candidatos.length) {
            return res.status(404).json({ error: 'No se encontró ningún grupo o contacto con ese nombre.' });
        }
        if (id === undefined && candidatos.length > 1) return res.json({ candidatos });

        const elegido = id === undefined ? candidatos[0] : candidatos.find(chat => chat.id === id);
        if (!elegido) return res.status(409).json({ error: 'Ese chat ya no coincide. Buscá el nombre de nuevo.' });
        const destinatario = { id: elegido.id, nombre: elegido.nombre, tipo: elegido.tipo };
        agenda.confirmarDestinatario(destinatario);
        res.json({ destinatario });
    });

    function validarMensaje(req, res, next) {
        const { texto, destinatarioId } = req.body ?? {};
        if (typeof texto !== 'string' || !texto.trim()) {
            return res.status(400).json({ error: 'Escribí un mensaje.' });
        }
        const destinatario = typeof destinatarioId === 'string' && agenda.destinatario(destinatarioId);
        if (!destinatario) {
            return res.status(400).json({ error: 'Guardá un destinatario confirmado antes de programar.' });
        }
        res.locals.destinatario = destinatario;
        next();
    }

    app.post('/api/mensajes', express.json(), validarMensaje, (req, res) => {
        const { texto, fecha, hora } = req.body;
        const programadoPara = parsearHorario(fecha, hora);
        if (!Number.isFinite(programadoPara) || programadoPara <= now()) {
            return res.status(400).json({ error: 'Elegí una fecha y hora futuras en hora de Argentina.' });
        }
        res.status(201).json({ mensaje: agenda.agregar(texto, programadoPara, res.locals.destinatario) });
    });
    app.post('/api/repetitivos', express.json(), validarMensaje, (req, res) => {
        const { texto, intervalo, inicio, fin } = req.body;
        if (!Number.isSafeInteger(intervalo) || intervalo <= 0) {
            return res.status(400).json({ error: 'El intervalo debe ser un número entero mayor que cero.' });
        }
        const duracion = minutosDelDia(fin) - minutosDelDia(inicio);
        if (!(duracion > 0)) {
            return res.status(400).json({ error: 'Elegí una hora de inicio y una de fin posterior en el mismo día.' });
        }
        if (intervalo > duracion) {
            return res.status(400).json({ error: 'El intervalo no puede superar la duración de la franja. Elegí un intervalo más corto o ampliá la franja.' });
        }
        const regla = agenda.agregarRegla(texto, { intervalo, inicio, fin }, res.locals.destinatario);
        res.status(201).json({ regla });
    });
    app.post('/api/repetitivos/:id/detener', (req, res) => {
        const id = Number(req.params.id);
        const regla = esId(id) && agenda.detenerRegla(id);
        if (!regla) return res.status(404).json({ error: 'No se encontró esa programación repetitiva.' });
        res.json({ regla });
    });
    app.use(express.static(path.join(__dirname, 'dist')));
    app.use((error, req, res, _next) => {
        if (error.status === 400 || error.status === 413) {
            return res.status(error.status).json({ error: 'La solicitud es inválida o el mensaje es demasiado largo.' });
        }
        console.error('Error del panel:', error);
        const detalle = req.method === 'DELETE' ? 'No se pudo eliminar. Volvé a intentar.' : 'No se pudo guardar o consultar la agenda.';
        res.status(500).json({ error: detalle });
    });

    let revision;
    const timer = setInterval(() => {
        if (revision) return;
        revision = agenda.procesar(whatsapp)
            .catch(error => console.error('Error al revisar la agenda:', error))
            .finally(() => { revision = null; });
    }, pollInterval);
    void whatsapp.iniciar();

    return {
        server,
        async cerrar() {
            clearInterval(timer);
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            await revision;
            whatsapp.cerrar();
            agenda.cerrar();
        },
    };
}

if (require.main === module) {
    const client = new Client({
        authStrategy: new LocalAuth({
            dataPath: path.join(process.env.LOCALAPPDATA, 'WWebJS', 'avisos'),
        }),
        puppeteer: { headless: true },
    });
    const host = process.argv.includes('--lan') ? '0.0.0.0' : '127.0.0.1';
    iniciarPanel({ client, host })
        .then(() => console.log('Panel disponible en http://127.0.0.1:3000'))
        .catch(error => {
            console.error('No se pudo iniciar el panel:', error.message);
            process.exitCode = 1;
        });
}

module.exports = { iniciarPanel };
