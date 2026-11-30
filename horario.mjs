import { DateTime } from 'luxon';

export const ZONA = 'America/Argentina/Buenos_Aires';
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

export function proximoHorario({ inicio, fin, intervalo, enviarAlInicio }, desde) {
    const apertura = minutosDelDia(inicio);
    const cierre = minutosDelDia(fin);
    const primerTurno = enviarAlInicio ? apertura : apertura + intervalo;
    if (!(primerTurno <= cierre)) return null;

    let dia = DateTime.fromMillis(desde, { zone: ZONA });
    const minuto = dia.hour * 60 + dia.minute + (dia.second || dia.millisecond ? 1 : 0);
    let turno = primerTurno + Math.ceil(Math.max(0, minuto - primerTurno) / intervalo) * intervalo;
    if (turno > cierre) {
        dia = dia.plus({ days: 1 });
        turno = primerTurno;
    }
    return dia.set({ hour: Math.floor(turno / 60), minute: turno % 60, second: 0, millisecond: 0 }).toMillis();
}
