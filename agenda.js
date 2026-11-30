const { DatabaseSync } = require('node:sqlite');
const { proximoHorario } = require('./horario.mjs');

const minuto = 60_000;
const avisoDesconexion = 'WhatsApp no estaba conectado a la hora del envío.';
const inicioDelMinuto = instante => Math.floor(instante / minuto) * minuto;

function migrar(db) {
    db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS mensajes (
            id INTEGER PRIMARY KEY,
            texto TEXT NOT NULL,
            creadoEn INTEGER,
            programadoPara INTEGER NOT NULL,
            estado TEXT NOT NULL DEFAULT 'pendiente',
            enviadoEn INTEGER,
            detalle TEXT
        );
        CREATE INDEX IF NOT EXISTS mensajes_agenda ON mensajes (estado, programadoPara, id);
        CREATE TABLE IF NOT EXISTS destinatarios (
            id TEXT PRIMARY KEY,
            nombre TEXT NOT NULL,
            tipo TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS repetitivos (
            id INTEGER PRIMARY KEY,
            texto TEXT NOT NULL,
            creadoEn INTEGER,
            destinatarioId TEXT NOT NULL,
            destinatarioNombre TEXT NOT NULL,
            destinatarioTipo TEXT NOT NULL,
            intervalo INTEGER NOT NULL,
            inicio TEXT NOT NULL,
            fin TEXT NOT NULL,
            enviarAlInicio INTEGER NOT NULL DEFAULT 0 CHECK (enviarAlInicio IN (0, 1)),
            estado TEXT NOT NULL DEFAULT 'activo',
            proximoEnvio INTEGER,
            enviados INTEGER NOT NULL DEFAULT 0,
            detalle TEXT
        );
        CREATE INDEX IF NOT EXISTS repetitivos_agenda ON repetitivos (estado, proximoEnvio, id);
        CREATE TABLE IF NOT EXISTS secuencias_agenda (tabla TEXT PRIMARY KEY, ultimo INTEGER NOT NULL);
        INSERT OR IGNORE INTO secuencias_agenda SELECT 'mensajes', COALESCE(MAX(id), 0) FROM mensajes;
        INSERT OR IGNORE INTO secuencias_agenda SELECT 'repetitivos', COALESCE(MAX(id), 0) FROM repetitivos;
    `);
    const columnas = new Set(db.prepare('PRAGMA table_info(mensajes)').all().map(columna => columna.name));
    if (!columnas.has('destinatarioId')) db.exec('ALTER TABLE mensajes ADD COLUMN destinatarioId TEXT');
    if (!columnas.has('destinatarioNombre')) {
        db.exec("ALTER TABLE mensajes ADD COLUMN destinatarioNombre TEXT NOT NULL DEFAULT 'Yo'");
    }
    if (!columnas.has('destinatarioTipo')) {
        db.exec("ALTER TABLE mensajes ADD COLUMN destinatarioTipo TEXT NOT NULL DEFAULT 'grupo'");
    }
    // Las filas anteriores conservan un orden de alta por ID cuando no tienen fecha de creación.
    if (!columnas.has('creadoEn')) db.exec('ALTER TABLE mensajes ADD COLUMN creadoEn INTEGER');
    const columnasReglas = new Set(db.prepare('PRAGMA table_info(repetitivos)').all().map(({ name }) => name));
    if (!columnasReglas.has('creadoEn')) {
        db.exec('ALTER TABLE repetitivos ADD COLUMN creadoEn INTEGER');
    }
    if (!columnasReglas.has('enviarAlInicio')) {
        db.exec('ALTER TABLE repetitivos ADD COLUMN enviarAlInicio INTEGER NOT NULL DEFAULT 0 CHECK (enviarAlInicio IN (0, 1))');
    }
    db.exec('COMMIT');
}

function openAgenda(filename, now) {
    const db = new DatabaseSync(filename);
    try {
        migrar(db);
    } catch (error) {
        db.close();
        throw error;
    }
    const arranque = now();
    db.prepare(`
        UPDATE mensajes
        SET estado = CASE estado WHEN 'enviando' THEN 'revisar' ELSE 'vencido' END,
            detalle = CASE estado
                WHEN 'enviando' THEN 'El envío se interrumpió. Revisá el grupo antes de volver a programarlo.'
                ELSE 'La hora programada pasó mientras el panel estaba apagado.'
            END
        WHERE estado = 'enviando' OR (estado = 'pendiente' AND programadoPara <= ?)
    `).run(arranque);
    const recuperar = db.prepare("SELECT * FROM repetitivos WHERE estado IN ('activo', 'enviando')");
    const actualizarTurno = db.prepare(`
        UPDATE repetitivos SET estado = ?, proximoEnvio = ?, detalle = ?
        WHERE id = ? AND estado = ? AND proximoEnvio IS ?
    `);
    for (const regla of recuperar.all()) {
        const interrumpido = regla.estado === 'enviando';
        // El cursor guardado impide volver a intentar turnos anteriores.
        const desde = Math.max(arranque, (regla.proximoEnvio ?? arranque) + Number(interrumpido));
        const siguiente = proximoHorario(regla, desde);
        if (!interrumpido && siguiente !== null && siguiente === regla.proximoEnvio) continue;

        const estado = siguiente === null ? 'sin_horario' : 'activo';
        let detalle = regla.detalle;
        if (siguiente === null) detalle = 'El intervalo supera la duración de la franja. La regla no tiene horarios de envío válidos.';
        if (interrumpido) {
            const aviso = 'El último envío se interrumpió y quedó sin confirmar.';
            detalle = siguiente === null ? `${aviso} ${detalle}` : aviso;
        }
        actualizarTurno.run(estado, siguiente, detalle, regla.id, regla.estado, regla.proximoEnvio);
    }

    const programados = db.prepare(`
        SELECT * FROM mensajes WHERE estado != 'enviado' ORDER BY creadoEn DESC, id DESC
    `);
    const enviados = db.prepare(`
        SELECT * FROM mensajes WHERE estado = 'enviado' ORDER BY enviadoEn DESC, id DESC
    `);
    const repetitivos = db.prepare('SELECT * FROM repetitivos ORDER BY creadoEn DESC, id DESC');
    const borrado = new Map([
        ['programados', ['mensajes', "estado != 'enviado'"]],
        ['enviados', ['mensajes', "estado = 'enviado'"]],
        ['repetitivos', ['repetitivos', '1', "estado IN ('activo', 'enviando')"]],
    ].map(([lista, [tabla, filtro, protegido = '0']]) => [lista, {
        ids: db.prepare(`SELECT id, (${protegido}) AS protegido FROM ${tabla} WHERE ${filtro}`),
        porId: db.prepare(`SELECT id, (${protegido}) AS protegido FROM ${tabla} WHERE ${filtro} AND id = ?`),
        uno: db.prepare(`DELETE FROM ${tabla} WHERE ${filtro} AND id = ? RETURNING id`),
        todos: db.prepare(`DELETE FROM ${tabla} WHERE ${filtro} RETURNING id`),
    }]));
    // Un ID eliminado no puede volver a identificar otra fila durante un envío o una confirmación.
    const reservarId = db.prepare('UPDATE secuencias_agenda SET ultimo = ultimo + 1 WHERE tabla = ? RETURNING ultimo');
    const confirmar = db.prepare(`
        INSERT INTO destinatarios (id, nombre, tipo) VALUES (?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET nombre = excluded.nombre, tipo = excluded.tipo
    `);
    const destinatarioConfirmado = db.prepare('SELECT * FROM destinatarios WHERE id = ?');
    const insertar = db.prepare(`
        INSERT INTO mensajes (id, texto, creadoEn, programadoPara, destinatarioId, destinatarioNombre, destinatarioTipo)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *
    `);
    const insertarRegla = db.prepare(`
        INSERT INTO repetitivos (
            id, texto, creadoEn, destinatarioId, destinatarioNombre, destinatarioTipo,
            intervalo, inicio, fin, enviarAlInicio, proximoEnvio
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `);
    const obtenerRegla = db.prepare('SELECT * FROM repetitivos WHERE id = ?');
    const detener = db.prepare(`
        UPDATE repetitivos SET estado = 'detenido', proximoEnvio = NULL
        WHERE id = ? AND estado IN ('activo', 'enviando') RETURNING *
    `);
    const detenerTodas = db.prepare(`
        UPDATE repetitivos SET estado = 'detenido', proximoEnvio = NULL
        WHERE estado IN ('activo', 'enviando') RETURNING id
    `);
    const activarRegla = db.prepare(`
        UPDATE repetitivos SET estado = 'activo', proximoEnvio = ?
        WHERE id = ? AND estado = 'detenido' RETURNING *
    `);
    const tomar = db.prepare(`
        UPDATE mensajes SET estado = 'enviando'
        WHERE id = (
            SELECT id FROM mensajes
            WHERE estado = 'pendiente' AND programadoPara <= ?
            ORDER BY programadoPara, id LIMIT 1
        ) AND estado = 'pendiente'
        RETURNING id, texto, destinatarioId
    `);
    const identificarAnterior = db.prepare("UPDATE mensajes SET destinatarioId = ? WHERE id = ? AND estado = 'enviando'");
    const terminar = db.prepare(`
        UPDATE mensajes SET estado = ?, detalle = ?, enviadoEn = ?
        WHERE id = ? AND estado = 'enviando'
    `);
    const reglasPendientes = db.prepare(`
        SELECT * FROM repetitivos WHERE estado = 'activo' AND proximoEnvio <= ? ORDER BY proximoEnvio, id
    `);
    const tomarRegla = db.prepare(`
        UPDATE repetitivos SET estado = 'enviando', proximoEnvio = ?
        WHERE id = ? AND estado = 'activo' AND proximoEnvio = ?
        RETURNING id
    `);
    const terminarRegla = db.prepare(`
        UPDATE repetitivos
        SET estado = CASE WHEN estado = 'enviando' THEN 'activo' ELSE estado END,
            proximoEnvio = CASE WHEN estado = 'enviando' THEN ? ELSE proximoEnvio END,
            enviados = enviados + ?, detalle = ?
        WHERE id = ?
    `);

    let envioEnCurso;

    async function enviar(whatsapp, lista, { id, destinatarioId, texto }, horario) {
        envioEnCurso = { lista, id };
        try {
            return await whatsapp.enviar(destinatarioId, texto, horario);
        } finally {
            envioEnCurso = undefined;
        }
    }

    async function procesarPuntual(whatsapp) {
        const mensaje = tomar.get(now());
        if (!mensaje) return;

        let { destinatarioId } = mensaje;
        if (!destinatarioId) {
            const { id, error } = await whatsapp.resolverYo();
            if (error) {
                terminar.run(error.estado, error.detalle, null, mensaje.id);
                return;
            }
            destinatarioId = id;
            if (!identificarAnterior.run(id, mensaje.id).changes) return;
        }

        const error = await enviar(whatsapp, 'programados', { ...mensaje, destinatarioId });
        if (error) {
            terminar.run(error.estado, error.detalle, null, mensaje.id);
        } else {
            terminar.run('enviado', null, now(), mensaje.id);
        }
    }

    function borrar({ ids, porId, uno, todos }, seleccion) {
        const multiple = seleccion instanceof Set;
        db.exec('BEGIN IMMEDIATE');
        try {
            const actuales = multiple ? ids.all() : porId.all(seleccion);
            if (multiple && (actuales.length !== seleccion.size || actuales.some(({ id }) => !seleccion.has(id)))) {
                db.exec('ROLLBACK');
                return null;
            }
            if (actuales.some(({ protegido }) => protegido)) {
                db.exec('ROLLBACK');
                return { bloqueado: true };
            }
            const filas = multiple ? todos.all() : uno.all(seleccion);
            db.exec('COMMIT');
            return { ids: filas.map(({ id }) => id) };
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    return {
        listar() {
            return { programados: programados.all(), enviados: enviados.all(), repetitivos: repetitivos.all() };
        },
        confirmarDestinatario({ id, nombre, tipo }) {
            confirmar.run(id, nombre, tipo);
        },
        destinatario(id) {
            return destinatarioConfirmado.get(id);
        },
        agregar(texto, programadoPara, destinatario) {
            const { ultimo } = reservarId.get('mensajes');
            return insertar.get(ultimo, texto, now(), programadoPara, destinatario.id, destinatario.nombre, destinatario.tipo);
        },
        agregarRegla(texto, regla, destinatario) {
            const { ultimo } = reservarId.get('repetitivos');
            const creadoEn = now();
            return insertarRegla.get(
                ultimo, texto, creadoEn, destinatario.id, destinatario.nombre, destinatario.tipo,
                regla.intervalo, regla.inicio, regla.fin, Number(regla.enviarAlInicio), proximoHorario(regla, creadoEn + 1),
            );
        },
        eliminar(lista, seleccion) {
            const resultado = borrar(borrado.get(lista), seleccion);
            if (!resultado || resultado.bloqueado) return resultado;

            const { ids } = resultado;
            const enCurso = envioEnCurso?.lista === lista && ids.includes(envioEnCurso.id);
            return { ids, enCurso };
        },
        detenerRegla(id) {
            return detener.get(id) ?? obtenerRegla.get(id);
        },
        detenerTodas() {
            return detenerTodas.all().map(({ id }) => id);
        },
        reanudarRegla(id) {
            const regla = obtenerRegla.get(id);
            if (regla?.estado !== 'detenido') return regla;
            const siguiente = proximoHorario(regla, now() + 1);
            return siguiente === null ? regla : activarRegla.get(siguiente, id);
        },
        async procesar(whatsapp) {
            await procesarPuntual(whatsapp);
            for (const regla of reglasPendientes.all(now())) {
                const instante = now();
                const conectadoDesde = whatsapp.conectadoDesde;
                // Admitir la demora normal del sondeo dentro del minuto de la cita.
                const desde = conectadoDesde === null ? instante + 1 : Math.max(conectadoDesde, inicioDelMinuto(instante));
                const horario = proximoHorario(regla, Math.max(regla.proximoEnvio, desde));
                if (horario > instante) {
                    const desconectado = conectadoDesde === null || regla.proximoEnvio < conectadoDesde;
                    const detalle = desconectado ? avisoDesconexion : regla.detalle;
                    actualizarTurno.run('activo', horario, detalle, regla.id, 'activo', regla.proximoEnvio);
                    continue;
                }

                if (!tomarRegla.get(horario, regla.id, regla.proximoEnvio)) continue;
                const error = await enviar(whatsapp, 'repetitivos', regla, horario);
                const siguiente = proximoHorario(regla, Math.max(horario + 1, inicioDelMinuto(now())));
                terminarRegla.run(siguiente, error ? 0 : 1, error?.detalle ?? null, regla.id);
            }
        },
        cerrar() {
            db.close();
        },
    };
}

module.exports = { openAgenda, avisoDesconexion };
