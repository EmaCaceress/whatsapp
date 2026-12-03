import { DateTime } from 'luxon';

export const ZONA = 'America/Argentina/Buenos_Aires';
export const MINUTO = 60_000;
export const MINUTOS_FOTO_PREDETERMINADOS = 5;
export const ERROR_MINUTOS_FOTO = 'Ingresá un número de minutos entre 0 y el intervalo de la regla.';
export const ALMUERZO_PREDETERMINADO = { inicioAlmuerzo: '12:00', finAlmuerzo: '13:00' };
export const ERROR_HORARIO_ALMUERZO = 'Elegí un fin del almuerzo posterior al inicio, en el mismo día.';
const formato = 'yyyy-MM-dd HH:mm';

export function parsearHorario(fecha, hora) {
    if (typeof fecha !== 'string' || typeof hora !== 'string') return NaN;

    const horario = `${fecha} ${hora}`;
    const fechaHora = DateTime.fromFormat(horario, formato, { zone: ZONA, locale: 'es-AR' });
    return fechaHora.isValid && fechaHora.toFormat(formato) === horario ? fechaHora.toMillis() : NaN;
}

export function minutosDelDia(hora) {
    if (typeof hora !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(hora)) return NaN;
    const [horas, minutos] = hora.split(':').map(Number);
    return horas * 60 + minutos;
}

function horaDelDia(dia, minuto) {
    return dia.set({ hour: Math.floor(minuto / 60), minute: minuto % 60, second: 0, millisecond: 0 }).toMillis();
}

export function dentroDeFranja({ inicio, fin }, instante) {
    const dia = DateTime.fromMillis(instante, { zone: ZONA });
    return instante >= horaDelDia(dia, minutosDelDia(inicio)) && instante <= horaDelDia(dia, minutosDelDia(fin));
}

export function horarioAlmuerzoValido(inicio, fin) {
    return minutosDelDia(fin) > minutosDelDia(inicio);
}

function pausaDelDia({
    pausarPorAlmuerzo, inicioAlmuerzo = ALMUERZO_PREDETERMINADO.inicioAlmuerzo,
    finAlmuerzo = ALMUERZO_PREDETERMINADO.finAlmuerzo,
}, dia) {
    if (!pausarPorAlmuerzo) return null;
    return {
        inicio: horaDelDia(dia, minutosDelDia(inicioAlmuerzo)),
        fin: horaDelDia(dia, minutosDelDia(finAlmuerzo)),
    };
}

export function finPausaAlmuerzo(regla, instante) {
    if (!regla.pausarPorAlmuerzo) return null;
    const pausa = pausaDelDia(regla, DateTime.fromMillis(instante, { zone: ZONA }));
    return instante >= pausa.inicio && instante < pausa.fin ? pausa.fin : null;
}

export function reanudacionAlmuerzo(regla, instante) {
    if (!regla.pausarPorAlmuerzo) return null;
    const { fin } = pausaDelDia(regla, DateTime.fromMillis(instante, { zone: ZONA }));
    return dentroDeFranja(regla, fin) ? fin : null;
}

export function mismaFranja(regla, anterior, actual) {
    if (anterior === null || anterior > actual || !dentroDeFranja(regla, anterior) || !dentroDeFranja(regla, actual)) {
        return false;
    }
    return DateTime.fromMillis(actual, { zone: ZONA }).hasSame(DateTime.fromMillis(anterior, { zone: ZONA }), 'day');
}

export function mismaFranjaActiva(regla, anterior, actual) {
    if (!mismaFranja(regla, anterior, actual)) return false;
    if (!regla.pausarPorAlmuerzo) return true;

    const dia = DateTime.fromMillis(actual, { zone: ZONA });
    const pausa = pausaDelDia(regla, dia);
    return actual < pausa.inicio || anterior >= pausa.fin;
}

export function minutosFotoValidos(minutos, intervalo) {
    return Number.isFinite(minutos) && minutos >= 0 && minutos <= intervalo;
}

function turnoDesde(primero, periodo, desde) {
    return primero + Math.ceil(Math.max(0, desde - primero) / periodo) * periodo;
}

function turnoDelDia(regla, dia, desde) {
    const { inicio, fin, intervalo, enviarAlInicio, reiniciadoEn } = regla;
    const apertura = horaDelDia(dia, minutosDelDia(inicio));
    const cierre = horaDelDia(dia, minutosDelDia(fin));
    const periodo = intervalo * MINUTO;
    const reinicio = reiniciadoEn == null ? null : DateTime.fromMillis(reiniciadoEn, { zone: ZONA });
    const reinicioDelDia = reinicio?.hasSame(dia, 'day') ? reiniciadoEn : null;
    const primero = reinicioDelDia === null ? apertura + (enviarAlInicio ? 0 : periodo) : reinicioDelDia + periodo;
    const turnoNormal = turnoDesde(primero, periodo, desde);
    const pausa = pausaDelDia(regla, dia);
    if (!pausa || pausa.fin < apertura || pausa.inicio > cierre) {
        return turnoNormal <= cierre ? turnoNormal : null;
    }
    if (turnoNormal < pausa.inicio && turnoNormal <= cierre) return turnoNormal;
    if (pausa.fin > cierre) return null;

    // El reinicio posterior al almuerzo puede cambiar el ritmo de los turnos restantes.
    const primeroTrasPausa = reinicioDelDia !== null && reinicioDelDia >= pausa.fin ? primero : pausa.fin;
    const turno = turnoDesde(primeroTrasPausa, periodo, desde);
    return turno <= cierre ? turno : null;
}

export function proximoHorario(regla, desde) {
    const dia = DateTime.fromMillis(desde, { zone: ZONA });
    const turno = turnoDelDia(regla, dia, desde);
    if (turno !== null) return turno;

    const siguienteDia = dia.plus({ days: 1 }).startOf('day');
    return turnoDelDia(regla, siguienteDia, siguienteDia.toMillis());
}
