import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DateTime } from 'luxon';
import { minutosDelDia, parsearHorario, ZONA } from '../horario.mjs';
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

function EncabezadoLista({ lista, elementos, confirmarBorrado }) {
    const bloqueada = lista === 'repetitivos' && elementos.some(repetitivoActivo);
    const motivo = bloqueada ? 'Detené los mensajes repetitivos activos para vaciar la lista.' : undefined;
    return (
        <div className="encabezado-lista">
            <div>
                <h2 id={`lista-${lista}`} tabIndex={-1}>{listas[lista]}</h2>
                {motivo && <p className="detalle">{motivo}</p>}
            </div>
            <Tacho etiqueta={`Vaciar lista ${listas[lista]}`} titulo={motivo} disabled={bloqueada || elementos.length === 0}
                onClick={() => confirmarBorrado({ lista, ids: elementos.map(({ id }) => id) })} />
        </div>
    );
}

function ConfirmarBorrado({ confirmacion, alCerrar, alEliminar }) {
    const dialogo = useRef(null);
    const [eliminando, setEliminando] = useState(false);
    const [error, setError] = useState('');
    const { lista, ids, elemento } = confirmacion;
    const nombreElemento = lista === 'repetitivos' ? 'regla' : 'mensaje';

    useEffect(() => {
        dialogo.current.showModal();
    }, []);

    function cerrar() {
        dialogo.current.close();
        alCerrar();
    }

    async function eliminar(evento) {
        evento.preventDefault();
        if (eliminando) return;
        setEliminando(true);
        setError('');
        try {
            await alEliminar(confirmacion);
            cerrar();
            document.getElementById(`lista-${lista}`)?.focus();
        } catch (error) {
            setError(errorSolicitud(error, 'No se pudo confirmar la eliminación. Volvé a intentar.'));
            setEliminando(false);
        }
    }

    return (
        <dialog ref={dialogo} className="tarjeta confirmacion" aria-labelledby="confirmacion-titulo"
            aria-describedby="confirmacion-detalle" onCancel={evento => {
                evento.preventDefault();
                if (!eliminando) cerrar();
            }}>
            <h2 id="confirmacion-titulo">{elemento ? `Eliminar ${nombreElemento}` : `Vaciar lista «${listas[lista]}»`}</h2>
            <div id="confirmacion-detalle">
                {elemento
                    ? <p className="confirmacion-elemento">{elemento.destinatarioNombre} · {elemento.texto}</p>
                    : <p>Se {ids.length === 1 ? 'eliminará' : 'eliminarán'} {ids.length} {nombreElemento}{ids.length === 1 ? '' : 's'} de esta lista.</p>}
                {efectosAlEliminar[lista] && <p className="detalle">{efectosAlEliminar[lista]}</p>}
            </div>
            {error && <p className="aviso error" role="alert">{error}</p>}
            <form className="confirmacion-acciones" onSubmit={eliminar}>
                <button type="button" className="secundario" autoFocus disabled={eliminando} onClick={cerrar}>Cancelar</button>
                <button type="submit" className="peligro" disabled={eliminando}>{eliminando ? 'Eliminando…' : 'Eliminar'}</button>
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
    const [candidatos, setCandidatos] = useState([]);
    const [buscando, setBuscando] = useState(false);
    const [error, setError] = useState('');
    const version = useRef(0);

    function editar(evento) {
        version.current += 1;
        setNombre(evento.target.value);
        alCambiar(null);
        setCandidatos([]);
        setError('');
        setBuscando(false);
    }

    async function confirmar(id) {
        const solicitud = ++version.current;
        alCambiar(null);
        setError('');
        setBuscando(true);
        try {
            const { destinatario: confirmado, candidatos: opciones } = await enviarSolicitud('/api/destinatarios', { nombre, id });
            if (solicitud !== version.current) return;
            setCandidatos(opciones ?? []);
            if (confirmado) {
                setNombre(confirmado.nombre);
                alCambiar(confirmado);
            }
        } catch (error) {
            if (solicitud !== version.current) return;
            setCandidatos([]);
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
            {candidatos.length > 0 && (
                <div className="coincidencias">
                    <p className="detalle" role="status">Hay varios chats con ese nombre. Elegí uno.</p>
                    <ul>
                        {candidatos.map(chat => (
                            <li key={chat.id}>
                                <button type="button" className="secundario" disabled={buscando}
                                    onClick={() => void confirmar(chat.id)}>
                                    <strong>{chat.nombre}</strong> · {tipos[chat.tipo]}
                                    <small>{chat.id}</small>
                                    {chat.participantes > 0 && <small>{chat.participantes} participantes</small>}
                                    {chat.actividad && <small>Última actividad · {formato.format(chat.actividad)}</small>}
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

        setGuardando(true);
        try {
            await enviarSolicitud(repetitivo ? '/api/repetitivos' : '/api/mensajes', {
                ...campos,
                ...(repetitivo ? { intervalo: Number(campos.intervalo) } : {}),
                destinatarioId: destinatario.id,
            });
            formulario.reset();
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
                    <label htmlFor={`${tipo}-texto`}>Mensaje</label>
                    <textarea id={`${tipo}-texto`} name="texto" rows={repetitivo ? 3 : 5} required />
                    {repetitivo ? (
                        <div className="horario franja">
                            <div>
                                <label htmlFor="intervalo">Intervalo en minutos</label>
                                <input id="intervalo" name="intervalo" type="number" min="1" step="1" required />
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

function estadoRepetitivo(regla, ahora) {
    if (regla.estado === 'detenido') return 'Detenido';
    if (regla.estado === 'enviando') return 'Enviando';
    if (regla.proximoEnvio === null) return 'Sin horarios válidos';

    const inicioFranja = DateTime.fromMillis(regla.proximoEnvio, { zone: ZONA })
        .startOf('day').plus({ minutes: minutosDelDia(regla.inicio) });
    if (ahora < inicioFranja.toMillis()) return `Esperando inicio · ${regla.inicio}`;
    return cuentaRegresiva(regla.proximoEnvio, ahora, true);
}

function FilaRepetitivo({ regla, ahora, alDetener, confirmarBorrado }) {
    const [deteniendo, setDeteniendo] = useState(false);
    const [error, setError] = useState('');
    const activa = repetitivoActivo(regla);

    async function detener() {
        setDeteniendo(true);
        setError('');
        try {
            await enviarSolicitud(`/api/repetitivos/${regla.id}/detener`);
            alDetener();
        } catch (error) {
            setError(errorSolicitud(error, 'No se pudo confirmar que la programación se detuvo.'));
        } finally {
            setDeteniendo(false);
        }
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
                <span className={`estado estado-${regla.estado}`}>
                    {estadoRepetitivo(regla, ahora)}
                </span>
                <span className="total-enviados">Enviados: {regla.enviados}</span>
                {regla.estado === 'activo' && regla.proximoEnvio !== null && (
                    <time dateTime={new Date(regla.proximoEnvio).toISOString()}>
                        Próximo envío · {formato.format(regla.proximoEnvio)}
                    </time>
                )}
                {activa && (
                    <button type="button" className="secundario detener" disabled={deteniendo} onClick={detener}>
                        {deteniendo ? 'Deteniendo…' : 'Detener'}
                    </button>
                )}
            </div>
            {regla.detalle && <p className="detalle">{regla.detalle}</p>}
            {error && <p className="aviso error" role="alert">{error}</p>}
        </li>
    );
}

function ListaRepetitivos({ reglas, ahora, cargando, alDetener, confirmarBorrado }) {
    return (
        <section className="tarjeta lista" aria-labelledby="lista-repetitivos">
            <EncabezadoLista lista="repetitivos" elementos={reglas} confirmarBorrado={confirmarBorrado} />
            {cargando ? <p className="vacio">Cargando agenda…</p> : reglas.length === 0 ? (
                <p className="vacio">No hay mensajes repetitivos.</p>
            ) : (
                <ul>
                    {reglas.map(regla => (
                        <FilaRepetitivo key={regla.id} regla={regla} ahora={ahora} alDetener={alDetener} confirmarBorrado={confirmarBorrado} />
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

    function confirmarBorrado(seleccion) {
        setAvisoBorrado('');
        setConfirmacion(seleccion);
    }

    async function eliminar({ lista, ids, elemento }) {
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
                    <ListaRepetitivos reglas={agenda?.repetitivos ?? []} ahora={ahora} cargando={cargando}
                        alDetener={actualizarAgenda} confirmarBorrado={confirmarBorrado} />
                </div>
            </section>
            {confirmacion && (
                <ConfirmarBorrado confirmacion={confirmacion} alCerrar={() => setConfirmacion(null)} alEliminar={eliminar} />
            )}
        </main>
    );
}

createRoot(document.getElementById('root')).render(<Panel />);
