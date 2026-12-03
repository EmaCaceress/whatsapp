const { DatabaseSync } = require('node:sqlite');
const {
    ALMUERZO_PREDETERMINADO, dentroDeFranja, ERROR_MINUTOS_FOTO, finPausaAlmuerzo, MINUTO, MINUTOS_FOTO_PREDETERMINADOS,
    minutosFotoValidos, mismaFranjaActiva, proximoHorario, reanudacionAlmuerzo,
} = require('./horario.mjs');

const avisoDesconexion = 'WhatsApp no estaba conectado a la hora del envío.';
const avisoSinHorario = 'La regla no tiene horarios de envío válidos.';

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
            reiniciadoEn INTEGER,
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
    if (!columnasReglas.has('reiniciadoEn')) db.exec('ALTER TABLE repetitivos ADD COLUMN reiniciadoEn INTEGER');
    const columnasNuevas = {
        reiniciarConFoto: 'INTEGER NOT NULL DEFAULT 0 CHECK (reiniciarConFoto IN (0, 1))',
        remitenteId: 'TEXT',
        resultadoFoto: 'TEXT',
        versionHorario: 'INTEGER NOT NULL DEFAULT 0',
        minutosFotoSinIA: 'REAL CHECK (minutosFotoSinIA BETWEEN 0 AND intervalo)',
        ultimoEnvioEn: 'INTEGER',
        reinicioAutomaticoEn: 'INTEGER',
        pausarPorAlmuerzo: 'INTEGER NOT NULL DEFAULT 0 CHECK (pausarPorAlmuerzo IN (0, 1))',
        inicioAlmuerzo: `TEXT NOT NULL DEFAULT '${ALMUERZO_PREDETERMINADO.inicioAlmuerzo}'`,
        finAlmuerzo: `TEXT NOT NULL DEFAULT '${ALMUERZO_PREDETERMINADO.finAlmuerzo}'`,
    };
    for (const [nombre, tipo] of Object.entries(columnasNuevas)) {
        if (!columnasReglas.has(nombre)) db.exec(`ALTER TABLE repetitivos ADD COLUMN ${nombre} ${tipo}`);
    }
    db.exec(`
        UPDATE repetitivos SET minutosFotoSinIA = MIN(${MINUTOS_FOTO_PREDETERMINADOS}, intervalo)
        WHERE minutosFotoSinIA IS NULL;
        CREATE TABLE IF NOT EXISTS fotos_seguimiento (id TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS repetitivos_seguimiento ON repetitivos (destinatarioId)
        WHERE reiniciarConFoto = 1;
        DROP INDEX IF EXISTS repetitivos_fotos;
        COMMIT;
    `);
}

function presentarRegla(fila) {
    if (!fila) return fila;
    const { ultimaFotoId, versionHorario, ultimoEnvioEn, reinicioAutomaticoEn, resultadoFoto, ...regla } = fila;
    return { ...regla, resultadoFoto: resultadoFoto === null ? null : JSON.parse(resultadoFoto) };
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
        UPDATE repetitivos SET estado = ?, proximoEnvio = ?, detalle = ?, versionHorario = versionHorario + 1
        WHERE id = ? AND estado = ? AND versionHorario = ? AND proximoEnvio IS ?
    `);
    for (const regla of recuperar.all()) {
        const interrumpido = regla.estado === 'enviando';
        // El cursor guardado impide volver a intentar turnos anteriores.
        const desde = Math.max(arranque, (regla.proximoEnvio ?? arranque) + Number(interrumpido));
        const siguiente = proximoHorario(regla, desde);
        if (!interrumpido && siguiente !== null && siguiente === regla.proximoEnvio) continue;

        const estado = siguiente === null ? 'sin_horario' : 'activo';
        let detalle = regla.detalle;
        if (siguiente === null) {
            detalle = regla.pausarPorAlmuerzo ? avisoSinHorario : `El intervalo supera la duración de la franja. ${avisoSinHorario}`;
        }
        if (interrumpido) {
            const aviso = 'El último envío se interrumpió y quedó sin confirmar.';
            detalle = siguiente === null ? `${aviso} ${detalle}` : aviso;
        }
        actualizarTurno.run(estado, siguiente, detalle, regla.id, regla.estado, regla.versionHorario, regla.proximoEnvio);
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
            intervalo, inicio, fin, enviarAlInicio, proximoEnvio, reiniciarConFoto, minutosFotoSinIA, remitenteId,
            pausarPorAlmuerzo, inicioAlmuerzo, finAlmuerzo, estado
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `);
    const obtenerRegla = db.prepare('SELECT * FROM repetitivos WHERE id = ?');
    const detener = db.prepare(`
        UPDATE repetitivos
        SET estado = 'detenido', proximoEnvio = NULL, versionHorario = versionHorario + 1
        WHERE id = ? AND estado IN ('activo', 'enviando') RETURNING *
    `);
    const detenerTodas = db.prepare(`
        UPDATE repetitivos
        SET estado = 'detenido', proximoEnvio = NULL, versionHorario = versionHorario + 1
        WHERE estado IN ('activo', 'enviando') RETURNING id
    `);
    const activarRegla = db.prepare(`
        UPDATE repetitivos SET estado = 'activo', proximoEnvio = ?, versionHorario = versionHorario + 1
        WHERE id = ? AND estado = 'detenido' RETURNING *
    `);
    const guardarReinicio = db.prepare(`
        UPDATE repetitivos
        SET proximoEnvio = :siguiente, reiniciadoEn = :referencia,
            reinicioAutomaticoEn = COALESCE(reinicioAutomaticoEn, :respuestaEn),
            versionHorario = versionHorario + :manual
        WHERE id = :id AND estado = 'activo' AND versionHorario = :version AND proximoEnvio IS :anterior
        RETURNING *
    `);
    const cambiarReinicioConFoto = db.prepare(`
        UPDATE repetitivos SET reiniciarConFoto = ?, minutosFotoSinIA = ?, versionHorario = versionHorario + 1
        WHERE id = ? RETURNING *
    `);
    const reglasDeSeguimiento = db.prepare(`
        SELECT * FROM repetitivos
        WHERE destinatarioId = ? AND reiniciarConFoto = 1
            AND (destinatarioTipo != 'grupo' OR remitenteId IS NULL OR remitenteId = ?)
    `);
    const reservarMedio = db.prepare('INSERT INTO fotos_seguimiento (id) VALUES (?) ON CONFLICT (id) DO NOTHING');
    const guardarResultadoFoto = db.prepare('UPDATE repetitivos SET resultadoFoto = ? WHERE id = ?');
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
        UPDATE repetitivos SET estado = 'enviando', proximoEnvio = ?, versionHorario = versionHorario + 1
        WHERE id = ? AND estado = 'activo' AND versionHorario = ? AND proximoEnvio IS ?
        RETURNING id
    `);
    const terminarRegla = db.prepare(`
        UPDATE repetitivos
        SET estado = CASE WHEN estado = 'enviando' THEN 'activo' ELSE estado END,
            proximoEnvio = CASE WHEN estado = 'enviando' THEN :siguiente ELSE proximoEnvio END,
            enviados = enviados + (:enviadoEn IS NOT NULL),
            ultimoEnvioEn = COALESCE(:enviadoEn, ultimoEnvioEn),
            reinicioAutomaticoEn = CASE WHEN :enviadoEn IS NOT NULL THEN NULL ELSE reinicioAutomaticoEn END,
            reiniciadoEn = CASE WHEN estado = 'enviando' THEN COALESCE(:ancla, reiniciadoEn) ELSE reiniciadoEn END,
            detalle = :detalle
        WHERE id = :id
    `);

    let envioEnCurso;

    function reglaEnviando(id) {
        return envioEnCurso?.lista === 'repetitivos' && envioEnCurso.id === id;
    }

    function pedidoPendiente(regla, instante) {
        return regla.reinicioAutomaticoEn === null && mismaFranjaActiva(regla, regla.ultimoEnvioEn, instante);
    }

    function reiniciarHorario(regla, referencia, desde = referencia, automatico = false) {
        const siguiente = proximoHorario({ ...regla, reiniciadoEn: referencia }, desde);
        return guardarReinicio.get({
            siguiente, referencia, respuestaEn: automatico && pedidoPendiente(regla, referencia) ? referencia : null,
            manual: Number(!automatico), id: regla.id, version: regla.versionHorario, anterior: regla.proximoEnvio,
        });
    }

    function impedimentoPorAlmuerzo(regla, referencia, ahora) {
        if (finPausaAlmuerzo(regla, referencia) !== null || finPausaAlmuerzo(regla, ahora) !== null) {
            return 'El horario se mantiene durante la pausa por almuerzo.';
        }
        const reanudacion = reanudacionAlmuerzo(regla, ahora);
        if (reanudacion !== null && ahora >= reanudacion && ahora < reanudacion + MINUTO
            && regla.proximoEnvio !== null && regla.proximoEnvio <= reanudacion) {
            return 'El envío de reanudación del almuerzo está pendiente.';
        }
        return null;
    }

    function transaccionSeguimiento(operacion) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const resultado = operacion();
            db.exec('COMMIT');
            return resultado;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    function elegibleParaSeguimiento(regla) {
        return regla.estado === 'activo' && !reglaEnviando(regla.id) && regla.proximoEnvio !== null;
    }

    function reglasVigentes(reglas, recibidaEn, ahora) {
        return reglas.map(({ id, versionHorario }) => {
            const regla = obtenerRegla.get(id);
            // Un reinicio automático anterior deja vigentes los lotes recibidos más tarde.
            if (regla?.reiniciarConFoto && regla.versionHorario === versionHorario
                && (regla.reiniciadoEn === null || regla.reiniciadoEn <= recibidaEn)
                && elegibleParaSeguimiento(regla) && mismaFranjaActiva(regla, recibidaEn, ahora)
                && !impedimentoPorAlmuerzo(regla, recibidaEn, ahora)) return regla;
            return null;
        }).filter(Boolean);
    }

    function registrarResultado(regla, id, recibidaEn, estado, motivo) {
        const anterior = regla.resultadoFoto && JSON.parse(regla.resultadoFoto);
        if (estado !== 'reiniciado' && anterior?.recibidaEn > recibidaEn) return;
        guardarResultadoFoto.run(JSON.stringify({ id, recibidaEn, estado, motivo }), regla.id);
    }

    async function enviar(whatsapp, lista, { id, destinatarioId, texto }, horario, duranteAlmuerzo) {
        envioEnCurso = { lista, id };
        try {
            return await whatsapp.enviar(destinatarioId, texto, horario, duranteAlmuerzo);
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
            return {
                programados: programados.all(), enviados: enviados.all(), repetitivos: repetitivos.all().map(presentarRegla),
                repetitivoEnCurso: envioEnCurso?.lista === 'repetitivos' ? envioEnCurso.id : null,
            };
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
            const siguiente = proximoHorario(regla, creadoEn + 1);
            return presentarRegla(insertarRegla.get(
                ultimo, texto, creadoEn, destinatario.id, destinatario.nombre, destinatario.tipo,
                regla.intervalo, regla.inicio, regla.fin, Number(regla.enviarAlInicio), siguiente,
                Number(regla.reiniciarConFoto), regla.minutosFotoSinIA, regla.remitenteId ?? null,
                Number(regla.pausarPorAlmuerzo ?? false), regla.inicioAlmuerzo ?? ALMUERZO_PREDETERMINADO.inicioAlmuerzo,
                regla.finAlmuerzo ?? ALMUERZO_PREDETERMINADO.finAlmuerzo, siguiente === null ? 'sin_horario' : 'activo',
            ));
        },
        eliminar(lista, seleccion) {
            const resultado = borrar(borrado.get(lista), seleccion);
            if (!resultado || resultado.bloqueado) return resultado;

            const { ids } = resultado;
            const enCurso = envioEnCurso?.lista === lista && ids.includes(envioEnCurso.id);
            return { ids, enCurso };
        },
        detenerRegla(id) {
            return presentarRegla(detener.get(id) ?? obtenerRegla.get(id));
        },
        detenerTodas() {
            return detenerTodas.all().map(({ id }) => id);
        },
        reanudarRegla(id) {
            const regla = obtenerRegla.get(id);
            if (regla?.estado !== 'detenido') return presentarRegla(regla);
            const siguiente = proximoHorario(regla, now() + 1);
            return presentarRegla(siguiente === null ? regla : activarRegla.get(siguiente, id));
        },
        configurarReinicioConFoto(id, habilitado, minutos) {
            const regla = obtenerRegla.get(id);
            if (!regla) return null;
            const ventana = minutos === undefined ? regla.minutosFotoSinIA : minutos;
            if (!minutosFotoValidos(ventana, regla.intervalo)) return { error: ERROR_MINUTOS_FOTO };

            const valor = Number(habilitado);
            if (valor === regla.reiniciarConFoto && ventana === regla.minutosFotoSinIA) return presentarRegla(regla);
            return presentarRegla(cambiarReinicioConFoto.get(valor, ventana, id));
        },
        registrarMedio(id, chatId, remitenteId, recibidaEn, esFoto) {
            return transaccionSeguimiento(() => {
                const reglas = reglasDeSeguimiento.all(chatId, remitenteId);
                if (!reglas.length) return [];
                if (!reservarMedio.run(id).changes) return null;

                const candidatas = [];
                for (const regla of reglas) {
                    if (!dentroDeFranja(regla, recibidaEn) || !elegibleParaSeguimiento(regla)) continue;
                    const impedimento = impedimentoPorAlmuerzo(regla, recibidaEn, recibidaEn);
                    if (impedimento) {
                        registrarResultado(regla, id, recibidaEn, 'mantenido', impedimento);
                        continue;
                    }
                    const rapida = esFoto && regla.minutosFotoSinIA > 0
                        && pedidoPendiente(regla, recibidaEn)
                        && recibidaEn <= regla.ultimoEnvioEn + regla.minutosFotoSinIA * MINUTO;
                    candidatas.push({ id: regla.id, versionHorario: regla.versionHorario, rapida });
                }
                return candidatas;
            });
        },
        seguimientoVigente({ reglas, recibidaEn }) {
            return reglasVigentes(reglas, recibidaEn, now()).length > 0;
        },
        resolverSeguimiento({ id, recibidaEn, reglas }, { cuenta, motivo }) {
            return transaccionSeguimiento(() => {
                const ahora = now();
                const reiniciadas = [];
                for (const regla of reglasVigentes(reglas, recibidaEn, ahora)) {
                    if (cuenta === true) {
                        if (!reiniciarHorario(regla, recibidaEn, ahora, true)) continue;
                        reiniciadas.push(regla.id);
                    }
                    const estado = cuenta === true ? 'reiniciado' : cuenta === false ? 'mantenido' : 'fallido';
                    registrarResultado(regla, id, recibidaEn, estado, motivo);
                }
                return reiniciadas;
            });
        },
        reiniciarIntervalo(id) {
            const regla = obtenerRegla.get(id);
            if (!regla) return null;
            if (regla.estado === 'enviando' || reglaEnviando(id)) {
                return { error: 'Esperá a que termine el envío para reiniciar el intervalo.' };
            }
            if (regla.estado !== 'activo') return { error: 'Activá la regla para reiniciar el intervalo.' };

            const ahora = now();
            const impedimento = impedimentoPorAlmuerzo(regla, ahora, ahora);
            if (impedimento) return { error: impedimento };
            if (!dentroDeFranja(regla, ahora)) {
                return { error: 'Solo podés reiniciar el intervalo dentro de la franja horaria.' };
            }
            const actualizada = reiniciarHorario(regla, ahora);
            return actualizada ? { regla: presentarRegla(actualizada) } : { error: 'La regla cambió. Volvé a intentar.' };
        },
        async procesar(whatsapp) {
            await procesarPuntual(whatsapp);
            for (const regla of reglasPendientes.all(now())) {
                const { id, proximoEnvio, versionHorario } = regla;
                const instante = now();
                const conectadoDesde = whatsapp.conectadoDesde;
                // Dar al sondeo un minuto para tomar cada turno, incluso si cae entre minutos enteros.
                const desde = conectadoDesde === null ? instante + 1 : Math.max(conectadoDesde, instante - MINUTO + 1);
                const finDePausa = finPausaAlmuerzo(regla, instante);
                const horario = proximoHorario(regla, Math.max(proximoEnvio, desde, finDePausa ?? desde));
                if (horario === null) {
                    actualizarTurno.run('sin_horario', null, avisoSinHorario, id, 'activo', versionHorario, proximoEnvio);
                    continue;
                }
                if (horario > instante) {
                    const desconectado = conectadoDesde === null || proximoEnvio < conectadoDesde;
                    const detalle = desconectado ? avisoDesconexion : regla.detalle;
                    actualizarTurno.run('activo', horario, detalle, id, 'activo', versionHorario, proximoEnvio);
                    continue;
                }

                if (!tomarRegla.get(horario, id, versionHorario, proximoEnvio)) continue;
                const duranteAlmuerzo = regla.pausarPorAlmuerzo ? () => finPausaAlmuerzo(regla, now()) !== null : undefined;
                const error = await enviar(whatsapp, 'repetitivos', regla, horario, duranteAlmuerzo);
                const terminadoEn = now();
                const enviadoEn = error ? null : terminadoEn;
                const ancla = regla.reiniciarConFoto && enviadoEn !== null && mismaFranjaActiva(regla, horario, enviadoEn)
                    ? enviadoEn : null;
                const siguiente = proximoHorario({ ...regla, reiniciadoEn: ancla ?? regla.reiniciadoEn },
                    Math.max(horario + 1, terminadoEn - MINUTO + 1));
                terminarRegla.run({ siguiente, enviadoEn, ancla, detalle: error?.detalle ?? null, id });
            }
        },
        cerrar() {
            db.close();
        },
    };
}

module.exports = { openAgenda, avisoDesconexion };
