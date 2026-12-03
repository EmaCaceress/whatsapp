import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DateTime } from 'luxon';
import {
    ALMUERZO_PREDETERMINADO, dentroDeFranja, ERROR_HORARIO_ALMUERZO, ERROR_MINUTOS_FOTO, finPausaAlmuerzo,
    horarioAlmuerzoValido, MINUTO, MINUTOS_FOTO_PREDETERMINADOS, minutosDelDia, minutosFotoValidos, parsearHorario, ZONA,
} from '../horario.mjs';
import './panel.css';

const formato = new Intl.DateTimeFormat('es-AR', {
    timeZone: ZONA,
    dateStyle: 'medium',
    timeStyle: 'short',
    hourCycle: 'h23',
});
const formatoEnvio = new Intl.DateTimeFormat('es-AR', {
    timeZone: ZONA,
    dateStyle: 'medium',
    timeStyle: 'medium',
    hourCycle: 'h23',
});
const estados = {
    enviando: 'Enviando',
    revisar: 'Revisar',
    vencido: 'Vencido',
    desconectado: 'WhatsApp desconectado',
    error: 'Error de envío',
};
const tipos = { grupo: 'Grupo', contacto: 'Contacto' };
const listas = {
    programados: 'Programados',
    enviados: 'Enviados',
    repetitivos: 'Mensajes repetitivos',
};
const efectosAlEliminar = {
    programados: 'Se cancelarán los envíos pendientes de los mensajes eliminados.',
    enviados: 'Los mensajes ya entregados siguen en WhatsApp.',
};
const repetitivoActivo = ({ estado }) => estado === 'activo' || estado === 'enviando';
const etiquetaReinicioConFoto = 'Reiniciar intervalo al recibir una foto de seguimiento';
const etiquetaVentanaFoto = 'Minutos para aceptar una foto sin IA';
const estadosFoto = {
    reiniciado: 'Intervalo reiniciado',
    mantenido: 'Horario mantenido',
    fallido: 'Análisis fallido',
};

async function enviarSolicitud(ruta, datos, method = 'POST') {
    const respuesta = await fetch(ruta, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(datos),
    });
    const resultado = await respuesta.json();
    if (!respuesta.ok) throw new Error(resultado.error);
    return resultado;
}

function errorSolicitud(error, alternativo) {
    return error instanceof TypeError || error instanceof SyntaxError ? alternativo : error.message;
}

function Destinatario({ nombre, tipo }) {
    return <p className="destinatario"><strong>{nombre}</strong><span>{tipos[tipo]}</span></p>;
}

function cuentaRegresiva(programadoPara, ahora, compacta = false) {
    const segundos = Math.ceil((programadoPara - ahora) / 1000);
    if (segundos <= 0) return 'Esperando envío';

    const dias = Math.floor(segundos / 86400);
    const partes = [Math.floor(segundos / 60) % 60, segundos % 60];
    if (!compacta || segundos >= 3600) partes.unshift(Math.floor(segundos / 3600) % 24);
    const reloj = partes
        .map(parte => String(parte).padStart(2, '0'))
        .join(':');
    return dias ? `${dias} ${dias === 1 ? 'día' : 'días'} · ${reloj}` : reloj;
}

function Tacho({ etiqueta, titulo = etiqueta, disabled, onClick }) {
    return (
        <button type="button" className="tacho" aria-label={etiqueta} title={titulo} disabled={disabled} onClick={onClick}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7" />
            </svg>
        </button>
    );
}

function Cruz({ etiqueta, motivo, onClick }) {
    return (
        <button type="button" className="cruz" aria-label={etiqueta} title={motivo ?? etiqueta} disabled={Boolean(motivo)} onClick={onClick}>
            <span aria-hidden="true">×</span>
        </button>
    );
}

function EncabezadoLista({ lista, elementos, confirmarBorrado, confirmarDetencion }) {
    const bloqueada = lista === 'repetitivos' && elementos.some(repetitivoActivo);
    const motivo = bloqueada ? 'Detené los mensajes repetitivos activos para vaciar la lista.' : undefined;
    const tacho = <Tacho etiqueta={`Vaciar lista ${listas[lista]}`} titulo={motivo} disabled={bloqueada || elementos.length === 0}
        onClick={() => confirmarBorrado({ lista, ids: elementos.map(({ id }) => id) })} />;
    return (
        <div className="encabezado-lista">
            <div>
                <h2 id={`lista-${lista}`} tabIndex={-1}>{listas[lista]}</h2>
                {motivo && <p className="detalle">{motivo}</p>}
            </div>
            {confirmarDetencion ? (
                <div className="acciones-repetitivos">
                    <button type="button" className="secundario" disabled={!bloqueada} onClick={confirmarDetencion}>
                        Detener todos
                    </button>
                    {tacho}
                </div>
            ) : tacho}
        </div>
    );
}

function ConfirmarAccion({ confirmacion, reglasActivas, alCerrar, alConfirmar }) {
    const dialogo = useRef(null);
    const [ocupado, setOcupado] = useState(false);
    const [error, setError] = useState('');
    const { lista, ids, elemento, detenerTodos } = confirmacion;
    const nombreElemento = lista === 'repetitivos' ? 'regla' : 'mensaje';
    const tituloBorrado = elemento ? `Eliminar ${nombreElemento}` : `Vaciar lista «${listas[lista]}»`;
    const titulo = detenerTodos ? '¿Detener todos los mensajes repetitivos?' : tituloBorrado;
    const etiqueta = detenerTodos ? 'Detener todos' : 'Eliminar';

    useEffect(() => {
        dialogo.current.showModal();
    }, []);

    function cerrar() {
        dialogo.current.close();
        alCerrar();
    }

    async function confirmar(evento) {
        evento.preventDefault();
        if (ocupado || (detenerTodos && reglasActivas === 0)) return;
        setOcupado(true);
        setError('');
        try {
            await alConfirmar(confirmacion);
            cerrar();
            document.getElementById(`lista-${lista}`)?.focus();
        } catch (error) {
            const detalle = detenerTodos ? 'No se pudo confirmar que las reglas se detuvieron.' : 'No se pudo confirmar la eliminación.';
            setError(errorSolicitud(error, `${detalle} Volvé a intentar.`));
            setOcupado(false);
        }
    }

    return (
        <dialog ref={dialogo} className="tarjeta confirmacion" aria-labelledby="confirmacion-titulo"
            aria-describedby="confirmacion-detalle" onCancel={evento => {
                evento.preventDefault();
                if (!ocupado) cerrar();
            }}>
            <h2 id="confirmacion-titulo">{titulo}</h2>
            <div id="confirmacion-detalle">
                {detenerTodos ? (
                    <p>{reglasActivas === 1 ? 'Se detendrá 1 regla activa.' : `Se detendrán ${reglasActivas} reglas activas.`}</p>
                ) : (
                    <>
                        {elemento
                            ? <p className="confirmacion-elemento">{elemento.destinatarioNombre} · {elemento.texto}</p>
                            : <p>Se {ids.length === 1 ? 'eliminará' : 'eliminarán'} {ids.length} {nombreElemento}{ids.length === 1 ? '' : 's'} de esta lista.</p>}
                        {efectosAlEliminar[lista] && <p className="detalle">{efectosAlEliminar[lista]}</p>}
                    </>
                )}
            </div>
            {error && <p className="aviso error" role="alert">{error}</p>}
            <form className="confirmacion-acciones" onSubmit={confirmar}>
                <button type="button" className="secundario" autoFocus disabled={ocupado} onClick={cerrar}>Cancelar</button>
                <button type="submit" className="peligro" disabled={ocupado || (detenerTodos && reglasActivas === 0)}>
                    {ocupado ? (detenerTodos ? 'Deteniendo…' : 'Eliminando…') : etiqueta}
                </button>
            </form>
        </dialog>
    );
}

function Lista({ lista, mensajes, ahora, cargando, confirmarBorrado }) {
    const historial = lista === 'enviados';
    return (
        <section className="tarjeta lista" aria-labelledby={`lista-${lista}`}>
            <EncabezadoLista lista={lista} elementos={mensajes} confirmarBorrado={confirmarBorrado} />
            {cargando
                ? <p className="vacio">Cargando agenda…</p>
                : mensajes.length === 0
                    ? <p className="vacio">{historial ? 'Todavía no hay mensajes enviados.' : 'No hay mensajes programados.'}</p>
                    : (
                        <ul>
                            {mensajes.map(mensaje => {
                                const instante = historial ? mensaje.enviadoEn : mensaje.programadoPara;
                                return (
                                    <li key={mensaje.id}>
                                        <div className="fila-encabezado">
                                            <Destinatario nombre={mensaje.destinatarioNombre} tipo={mensaje.destinatarioTipo} />
                                            <Cruz etiqueta="Eliminar mensaje" onClick={() => confirmarBorrado({ lista, elemento: mensaje })} />
                                        </div>
                                        <p className="texto-mensaje">{mensaje.texto}</p>
                                        <div className="datos-mensaje">
                                            <time dateTime={new Date(instante).toISOString()}>
                                                {(historial ? formatoEnvio : formato).format(instante)}
                                            </time>
                                            {!historial && (
                                                <span className={`estado estado-${mensaje.estado}`}>
                                                    {mensaje.estado === 'pendiente'
                                                        ? cuentaRegresiva(instante, ahora)
                                                        : estados[mensaje.estado]}
                                                </span>
                                            )}
                                        </div>
                                        {mensaje.detalle && <p className="detalle">{mensaje.detalle}</p>}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
        </section>
    );
}

function SelectorDestinatario({ campo, destinatario, alCambiar, ocupado }) {
    const [nombre, setNombre] = useState('');
    const [sugerencias, setSugerencias] = useState(null);
    const [buscando, setBuscando] = useState(false);
    const [error, setError] = useState('');
    const version = useRef(0);

    function editar(evento) {
        version.current += 1;
        setNombre(evento.target.value);
        alCambiar(null);
        setSugerencias(null);
        setError('');
        setBuscando(false);
    }

    async function confirmar(id) {
        const solicitud = ++version.current;
        alCambiar(null);
        setError('');
        setBuscando(true);
        try {
            const { destinatario: confirmado, candidatos, exacta } = await enviarSolicitud('/api/destinatarios', { nombre, id });
            if (solicitud !== version.current) return;
            setSugerencias(candidatos ? { candidatos, exacta } : null);
            if (confirmado) {
                setNombre(confirmado.nombre);
                alCambiar(confirmado);
            }
        } catch (error) {
            if (solicitud !== version.current) return;
            setSugerencias(null);
            setError(errorSolicitud(error, 'No se pudo verificar el destinatario. Volvé a intentar.'));
        } finally {
            if (solicitud === version.current) setBuscando(false);
        }
    }

    return (
        <form className="selector" onSubmit={evento => { evento.preventDefault(); void confirmar(); }}>
            <label htmlFor={campo}>Nombre del grupo o contacto</label>
            <div className="busqueda">
                <input id={campo} type="text" value={nombre} onChange={editar} disabled={ocupado} required />
                <button type="submit" disabled={ocupado || buscando || !nombre.trim()}>
                    {buscando ? 'Buscando…' : 'Guardar'}
                </button>
            </div>
            {error && <p className="aviso error" role="alert">{error}</p>}
            {destinatario && (
                <p className="aviso" role="status">Destinatario confirmado · <strong>{destinatario.nombre}</strong> ({tipos[destinatario.tipo]})</p>
            )}
            {sugerencias && (
                <div className="coincidencias">
                    <p className="detalle" role="status">
                        {sugerencias.exacta
                            ? 'Hay varios destinatarios con ese nombre. Elegí uno.'
                            : 'Elegí un destinatario de las sugerencias para guardarlo.'}
                    </p>
                    <ul>
                        {sugerencias.candidatos.map(candidato => (
                            <li key={candidato.id}>
                                <button type="button" className="secundario" disabled={ocupado || buscando}
                                    onClick={() => void confirmar(candidato.id)}>
                                    <strong>{candidato.nombre}</strong> · {tipos[candidato.tipo]}
                                    {candidato.terminacionTelefono && <small>Teléfono terminado en {candidato.terminacionTelefono}</small>}
                                    {candidato.participantes > 0 && <small>{candidato.participantes} participantes</small>}
                                    {candidato.actividad && <small>Última actividad · {formato.format(candidato.actividad)}</small>}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </form>
    );
}

function Formulario({ tipo, ahora, alGuardar }) {
    const repetitivo = tipo === 'repetitivo';
    const [destinatario, setDestinatario] = useState(null);
    const [guardando, setGuardando] = useState(false);
    const [aviso, setAviso] = useState(null);
    const [pausarPorAlmuerzo, setPausarPorAlmuerzo] = useState(false);
    const [reiniciarConFoto, setReiniciarConFoto] = useState(false);
    const [intervalo, setIntervalo] = useState('');
    const [ventanaFoto, setVentanaFoto] = useState(null);
    const maximoFoto = Number(intervalo) > 0 ? Number(intervalo) : undefined;
    const ventanaPredeterminada = Math.min(MINUTOS_FOTO_PREDETERMINADOS, maximoFoto ?? MINUTOS_FOTO_PREDETERMINADOS);

    async function programar(evento) {
        evento.preventDefault();
        if (guardando || !destinatario) return;
        const formulario = evento.currentTarget;
        const campos = Object.fromEntries(new FormData(formulario));
        setAviso(null);
        if (!campos.texto.trim()) {
            setAviso({ error: true, texto: 'Escribí un mensaje.' });
            return;
        }
        if (!repetitivo && !(parsearHorario(campos.fecha, campos.hora) > Date.now())) {
            setAviso({ error: true, texto: 'Elegí una fecha y hora futuras en hora de Argentina.' });
            return;
        }
        if (pausarPorAlmuerzo && !horarioAlmuerzoValido(campos.inicioAlmuerzo, campos.finAlmuerzo)) {
            setAviso({ error: true, texto: ERROR_HORARIO_ALMUERZO });
            return;
        }
        const minutosFotoSinIA = campos.minutosFotoSinIA === '' ? NaN : Number(campos.minutosFotoSinIA);
        if (reiniciarConFoto && !minutosFotoValidos(minutosFotoSinIA, Number(campos.intervalo))) {
            setAviso({ error: true, texto: ERROR_MINUTOS_FOTO });
            return;
        }

        setGuardando(true);
        try {
            await enviarSolicitud(repetitivo ? '/api/repetitivos' : '/api/mensajes', {
                ...campos,
                ...(repetitivo ? {
                    intervalo: Number(campos.intervalo),
                    enviarAlInicio: campos.enviarAlInicio === 'on',
                    reiniciarConFoto,
                    ...(reiniciarConFoto ? { minutosFotoSinIA } : {}),
                    pausarPorAlmuerzo,
                } : {}),
                destinatarioId: destinatario.id,
            });
            formulario.reset();
            setPausarPorAlmuerzo(false);
            setReiniciarConFoto(false);
            setIntervalo('');
            setVentanaFoto(null);
            alGuardar();
            setAviso({ error: false, texto: repetitivo ? 'Mensaje repetitivo programado.' : 'Mensaje programado.' });
        } catch (error) {
            const detalle = errorSolicitud(error, 'No se pudo confirmar que el mensaje se guardó.');
            setAviso({ error: true, texto: detalle });
        } finally {
            setGuardando(false);
        }
    }

    return (
        <section className="tarjeta formulario">
            <h2>{repetitivo ? 'Nuevo mensaje repetitivo' : 'Nuevo mensaje'}</h2>
            <SelectorDestinatario campo={`${tipo}-destinatario`} destinatario={destinatario}
                alCambiar={setDestinatario} ocupado={guardando} />
            <form onSubmit={programar} noValidate>
                <fieldset disabled={guardando || !destinatario}>
                    {repetitivo && (
                        <div className="opciones-regla">
                            <label className="opcion-regla">
                                <input type="checkbox" name="enviarAlInicio" />
                                Enviar el primer mensaje al iniciar la franja
                            </label>
                            <label className="opcion-regla">
                                <input type="checkbox" checked={reiniciarConFoto}
                                    onChange={evento => setReiniciarConFoto(evento.target.checked)} />
                                {etiquetaReinicioConFoto}
                            </label>
                            {reiniciarConFoto && (
                                <div className="ventana-foto">
                                    <label htmlFor="minutosFotoSinIA">{etiquetaVentanaFoto}</label>
                                    <input id="minutosFotoSinIA" name="minutosFotoSinIA" type="number"
                                        min="0" max={maximoFoto} step="any" required
                                        value={ventanaFoto ?? ventanaPredeterminada}
                                        onChange={evento => setVentanaFoto(evento.target.value)} />
                                </div>
                            )}
                            <label className="opcion-regla">
                                <input type="checkbox" name="pausarPorAlmuerzo" checked={pausarPorAlmuerzo}
                                    onChange={evento => setPausarPorAlmuerzo(evento.target.checked)} />
                                Pausar durante el almuerzo
                            </label>
                            <fieldset className="horario almuerzo" aria-label="Horario del almuerzo"
                                hidden={!pausarPorAlmuerzo} disabled={!pausarPorAlmuerzo}>
                                <div>
                                    <label htmlFor="inicioAlmuerzo">Inicio del almuerzo</label>
                                    <input id="inicioAlmuerzo" name="inicioAlmuerzo" type="time"
                                        defaultValue={ALMUERZO_PREDETERMINADO.inicioAlmuerzo} required />
                                </div>
                                <div>
                                    <label htmlFor="finAlmuerzo">Fin del almuerzo</label>
                                    <input id="finAlmuerzo" name="finAlmuerzo" type="time"
                                        defaultValue={ALMUERZO_PREDETERMINADO.finAlmuerzo} required />
                                </div>
                            </fieldset>
                        </div>
                    )}
                    <label htmlFor={`${tipo}-texto`}>Mensaje</label>
                    <textarea id={`${tipo}-texto`} name="texto" rows={repetitivo ? 3 : 5} required />
                    {repetitivo ? (
                        <div className="horario franja">
                            <div>
                                <label htmlFor="intervalo">Intervalo en minutos</label>
                                <input id="intervalo" name="intervalo" type="number" min="1" step="1" required
                                    value={intervalo} onChange={evento => setIntervalo(evento.target.value)} />
                            </div>
                            <div>
                                <label htmlFor="inicio">Hora de inicio</label>
                                <input id="inicio" name="inicio" type="time" required />
                            </div>
                            <div>
                                <label htmlFor="fin">Hora de fin</label>
                                <input id="fin" name="fin" type="time" required />
                            </div>
                        </div>
                    ) : (
                        <div className="horario">
                            <div>
                                <label htmlFor="fecha">Fecha</label>
                                <input id="fecha" name="fecha" type="date" required
                                    min={DateTime.fromMillis(ahora, { zone: ZONA }).toISODate()} />
                            </div>
                            <div>
                                <label htmlFor="hora">Hora</label>
                                <input id="hora" name="hora" type="time" required />
                            </div>
                        </div>
                    )}
                    <button type="submit">{guardando ? 'Guardando…' : 'Programar'}</button>
                </fieldset>
                {aviso && (
                    <p className={aviso.error ? 'aviso error' : 'aviso'} role={aviso.error ? 'alert' : 'status'}>
                        {aviso.texto}
                    </p>
                )}
            </form>
        </section>
    );
}

function estadoRepetitivo({ estado, inicio }, proximoEnvio, ahora) {
    if (estado === 'detenido') return 'Detenido';
    if (estado === 'enviando') return 'Enviando';
    if (proximoEnvio === null) return 'Sin horarios válidos';

    const inicioFranja = DateTime.fromMillis(proximoEnvio, { zone: ZONA })
        .startOf('day').plus({ minutes: minutosDelDia(inicio) });
    if (ahora < inicioFranja.toMillis()) return `Esperando inicio · ${inicio}`;
    return cuentaRegresiva(proximoEnvio, ahora, true);
}

function FilaRepetitivo({ regla, ahora, enviando, alCambiarRegla, confirmarBorrado }) {
    const [accionEnCurso, setAccionEnCurso] = useState(null);
    const [error, setError] = useState('');
    const activa = repetitivoActivo(regla);
    const finDePausa = regla.estado === 'detenido' ? null : finPausaAlmuerzo(regla, ahora);
    const puedeReiniciar = regla.estado === 'activo' && !enviando && finDePausa === null && dentroDeFranja(regla, ahora);
    const reiniciando = accionEnCurso?.nombre === 'reiniciar-intervalo';
    const proximoEnvio = reiniciando ? accionEnCurso.proximoEnvio : regla.proximoEnvio;
    const reanudaTrasAlmuerzo = finDePausa !== null && proximoEnvio !== null && proximoEnvio <= finDePausa
        && dentroDeFranja(regla, finDePausa);
    const resultadoFoto = regla.resultadoFoto;

    async function cambiarRegla(accion, datos, metodo) {
        setAccionEnCurso({ nombre: accion, proximoEnvio: regla.proximoEnvio });
        setError('');
        try {
            const { regla: actualizada } = await enviarSolicitud(`/api/repetitivos/${regla.id}/${accion}`, datos, metodo);
            alCambiarRegla(actualizada);
        } catch (error) {
            const mensajes = {
                'reiniciar-intervalo': 'No se pudo reiniciar el intervalo.',
                'reinicio-con-foto': 'No se pudo guardar la opción de reinicio con foto.',
            };
            const detalle = mensajes[accion] ?? `No se pudo ${accion} la programación.`;
            setError(errorSolicitud(error, detalle));
        } finally {
            setAccionEnCurso(null);
        }
    }

    function guardarVentanaFoto(evento) {
        evento.preventDefault();
        const minutosFotoSinIA = Number(new FormData(evento.currentTarget).get('minutosFotoSinIA'));
        void cambiarRegla('reinicio-con-foto', { habilitado: true, minutosFotoSinIA }, 'PATCH');
    }

    return (
        <li>
            <div className="fila-encabezado">
                <Destinatario nombre={regla.destinatarioNombre} tipo={regla.destinatarioTipo} />
                <Cruz etiqueta="Eliminar regla" motivo={activa ? 'Detené esta regla para poder eliminarla.' : undefined}
                    onClick={() => confirmarBorrado({ lista: 'repetitivos', elemento: regla })} />
            </div>
            <p className="texto-mensaje">{regla.texto}</p>
            <p className="detalle">Cada {regla.intervalo} min · {regla.inicio} a {regla.fin}</p>
            <div className="datos-mensaje">
                <span className={`estado estado-${finDePausa === null ? regla.estado : 'almuerzo'}`}>
                    {finDePausa === null ? estadoRepetitivo(regla, proximoEnvio, ahora) : (
                        <>
                            En pausa por almuerzo hasta las {regla.finAlmuerzo}
                            {reanudaTrasAlmuerzo && ` · ${cuentaRegresiva(finDePausa, ahora, true)}`}
                        </>
                    )}
                </span>
                <span className="total-enviados">Enviados: {regla.enviados}</span>
                {regla.estado === 'activo' && proximoEnvio !== null && !reanudaTrasAlmuerzo && (
                    <time dateTime={new Date(proximoEnvio).toISOString()}>
                        Próximo envío · {(proximoEnvio % MINUTO ? formatoEnvio : formato).format(proximoEnvio)}
                    </time>
                )}
                <div className="acciones-repetitivos">
                    <button type="button" className="secundario" disabled={accionEnCurso !== null || !puedeReiniciar}
                        onClick={() => cambiarRegla('reiniciar-intervalo')}>
                        {reiniciando ? 'Reiniciando…' : 'Reiniciar intervalo'}
                    </button>
                    {(activa || regla.estado === 'detenido') && (
                        <button type="button" className="secundario" disabled={accionEnCurso !== null}
                            onClick={() => cambiarRegla(activa ? 'detener' : 'reanudar')}>
                            {activa ? 'Detener' : 'Reanudar'}
                        </button>
                    )}
                </div>
            </div>
            <label className="opcion-regla">
                <input type="checkbox" checked={Boolean(regla.reiniciarConFoto)} disabled={accionEnCurso !== null}
                    onChange={evento => cambiarRegla('reinicio-con-foto', { habilitado: evento.target.checked }, 'PATCH')} />
                {etiquetaReinicioConFoto}
            </label>
            {Boolean(regla.reiniciarConFoto) && (
                <form className="ventana-foto" key={regla.minutosFotoSinIA} onSubmit={guardarVentanaFoto}>
                    <label htmlFor={`minutosFotoSinIA-${regla.id}`}>{etiquetaVentanaFoto}</label>
                    <div className="busqueda">
                        <input id={`minutosFotoSinIA-${regla.id}`} name="minutosFotoSinIA" type="number"
                            min="0" max={regla.intervalo} step="any" defaultValue={regla.minutosFotoSinIA} required
                            disabled={accionEnCurso !== null} />
                        <button className="secundario" disabled={accionEnCurso !== null}>Guardar</button>
                    </div>
                </form>
            )}
            {resultadoFoto && (
                <p className="detalle">
                    <strong>{estadosFoto[resultadoFoto.estado]}</strong> ·{' '}
                    <time dateTime={new Date(resultadoFoto.recibidaEn).toISOString()}>{formatoEnvio.format(resultadoFoto.recibidaEn)}</time>
                    {' · '}{resultadoFoto.motivo}
                </p>
            )}
            {regla.detalle && <p className="detalle">{regla.detalle}</p>}
            {error && <p className="aviso error" role="alert">{error}</p>}
        </li>
    );
}

function ListaRepetitivos({ reglas, ahora, cargando, repetitivoEnCurso, alCambiarRegla, confirmarBorrado, confirmarDetencion }) {
    return (
        <section className="tarjeta lista" aria-labelledby="lista-repetitivos">
            <EncabezadoLista lista="repetitivos" elementos={reglas} confirmarBorrado={confirmarBorrado}
                confirmarDetencion={confirmarDetencion} />
            {cargando ? <p className="vacio">Cargando agenda…</p> : reglas.length === 0 ? (
                <p className="vacio">No hay mensajes repetitivos.</p>
            ) : (
                <ul>
                    {reglas.map(regla => (
                        <FilaRepetitivo key={regla.id} regla={regla} ahora={ahora} enviando={repetitivoEnCurso === regla.id}
                            alCambiarRegla={alCambiarRegla} confirmarBorrado={confirmarBorrado} />
                    ))}
                </ul>
            )}
        </section>
    );
}

function Navegacion({ seccion, alCambiar, conexion }) {
    const [menuAbierto, setMenuAbierto] = useState(false);
    const botonMenu = useRef(null);

    function cerrarMenu() {
        setMenuAbierto(false);
        botonMenu.current.focus();
    }

    function elegir(destino) {
        alCambiar(destino);
        if (menuAbierto) cerrarMenu();
    }

    function manejarTecla(evento) {
        if (evento.key === 'Escape' && menuAbierto && botonMenu.current.getClientRects().length) {
            evento.preventDefault();
            cerrarMenu();
        }
    }

    return (
        <nav className="secciones" aria-label="Secciones de la agenda" onKeyDown={manejarTecla}>
            <p className="conexion" role="status" data-listo={conexion?.listo ?? false}>
                {conexion?.mensaje ?? 'Consultando conexión…'}
            </p>
            <button ref={botonMenu} type="button" className="menu-secciones" aria-label="Menú de secciones"
                aria-expanded={menuAbierto} aria-controls="opciones-secciones" onClick={() => setMenuAbierto(abierto => !abierto)}>
                <span aria-hidden="true" />
            </button>
            <div className="opciones-secciones" id="opciones-secciones" data-abierto={menuAbierto}>
                <button type="button" aria-pressed={seccion === 'puntual'} aria-controls="seccion-puntual" onClick={() => elegir('puntual')}>
                    Mensajes programados
                </button>
                <button type="button" aria-pressed={seccion === 'repetitivo'} aria-controls="seccion-repetitivo" onClick={() => elegir('repetitivo')}>
                    Mensajes repetitivos
                </button>
            </div>
        </nav>
    );
}

function Panel() {
    const [seccion, setSeccion] = useState('puntual');
    const [agenda, setAgenda] = useState(null);
    const [ahora, setAhora] = useState(Date.now);
    const [errorAgenda, setErrorAgenda] = useState('');
    const [versionAgenda, setVersionAgenda] = useState(0);
    const versionActual = useRef(0);
    const [confirmacion, setConfirmacion] = useState(null);
    const [avisoBorrado, setAvisoBorrado] = useState('');

    useEffect(() => {
        const reloj = setInterval(() => setAhora(Date.now()), 1000);
        return () => clearInterval(reloj);
    }, []);

    useEffect(() => {
        const abort = new AbortController();
        let timer;
        async function consultar() {
            try {
                const respuesta = await fetch('/api/mensajes', { signal: abort.signal });
                if (!respuesta.ok) throw new Error();
                const datos = await respuesta.json();
                if (abort.signal.aborted || versionAgenda !== versionActual.current) return;
                setAgenda(datos);
                setErrorAgenda('');
            } catch {
                if (!abort.signal.aborted && versionAgenda === versionActual.current) {
                    setErrorAgenda('No se pudo actualizar la agenda. Volviendo a intentar…');
                }
            } finally {
                if (!abort.signal.aborted) timer = setTimeout(consultar, 1000);
            }
        }
        void consultar();
        return () => {
            abort.abort();
            clearTimeout(timer);
        };
    }, [versionAgenda]);

    function actualizarAgenda() {
        setVersionAgenda(++versionActual.current);
    }

    function actualizarRegla(regla) {
        actualizarAgenda();
        setAhora(Date.now());
        setAgenda(actual => ({
            ...actual,
            repetitivos: actual.repetitivos.map(item => item.id === regla.id ? regla : item),
        }));
    }

    function confirmarBorrado(seleccion) {
        setAvisoBorrado('');
        setConfirmacion(seleccion);
    }

    async function aplicarConfirmacion({ lista, ids, elemento, detenerTodos }) {
        if (detenerTodos) {
            await enviarSolicitud('/api/repetitivos/detener-todos');
            actualizarAgenda();
            return;
        }
        const ruta = elemento ? `/api/${lista}/${elemento.id}` : `/api/${lista}`;
        const resultado = await enviarSolicitud(ruta, elemento ? undefined : { ids }, 'DELETE');
        const eliminados = new Set(resultado.ids);
        actualizarAgenda();
        setAgenda(actual => ({ ...actual, [lista]: actual[lista].filter(({ id }) => !eliminados.has(id)) }));
        if (resultado.enCurso) {
            setAvisoBorrado('Había un envío en curso. Puede llegar al chat de WhatsApp.');
        }
    }

    const cargando = !agenda && !errorAgenda;
    const reglas = agenda?.repetitivos ?? [];
    return (
        <main>
            <header className="encabezado">
                <h1>Agenda de WhatsApp</h1>
                <p className="contexto">Hora de Argentina</p>
            </header>

            <Navegacion seccion={seccion} alCambiar={setSeccion} conexion={agenda?.conexion} />
            {errorAgenda && <p className="error-actualizacion" role="status">{errorAgenda}</p>}
            {avisoBorrado && <p className="aviso-borrado" role="status">{avisoBorrado}</p>}
            <section id="seccion-puntual" aria-label="Mensajes programados" hidden={seccion !== 'puntual'}>
                <div className="panel">
                    <Formulario tipo="puntual" ahora={ahora} alGuardar={actualizarAgenda} />
                    <div className="agenda">
                        <Lista lista="programados" mensajes={agenda?.programados ?? []} ahora={ahora} cargando={cargando}
                            confirmarBorrado={confirmarBorrado} />
                        <Lista lista="enviados" mensajes={agenda?.enviados ?? []} ahora={ahora} cargando={cargando}
                            confirmarBorrado={confirmarBorrado} />
                    </div>
                </div>
            </section>
            <section id="seccion-repetitivo" aria-label="Mensajes repetitivos" hidden={seccion !== 'repetitivo'}>
                <div className="agenda">
                    <Formulario tipo="repetitivo" ahora={ahora} alGuardar={actualizarAgenda} />
                    <ListaRepetitivos reglas={reglas} ahora={ahora} cargando={cargando} repetitivoEnCurso={agenda?.repetitivoEnCurso}
                        alCambiarRegla={actualizarRegla} confirmarBorrado={confirmarBorrado}
                        confirmarDetencion={() => setConfirmacion({ lista: 'repetitivos', detenerTodos: true })} />
                </div>
            </section>
            {confirmacion && (
                <ConfirmarAccion confirmacion={confirmacion} reglasActivas={reglas.filter(repetitivoActivo).length}
                    alCerrar={() => setConfirmacion(null)} alConfirmar={aplicarConfirmacion} />
            )}
        </main>
    );
}

createRoot(document.getElementById('root')).render(<Panel />);
