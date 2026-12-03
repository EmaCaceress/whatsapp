function normalizarNombre(nombre) {
    return typeof nombre === 'string'
        ? nombre.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-AR').trim().replace(/\s+/g, ' ')
        : '';
}

const idPersonal = id => typeof id === 'string' && /^[^\s@]+@(?:c\.us|lid|s\.whatsapp\.net)$/.test(id);
const telefonoDeId = id => /^(\d+)@(?:c\.us|s\.whatsapp\.net)$/.exec(id)?.[1];
const esLid = id => typeof id === 'string' && id.endsWith('@lid');

async function buscarDestinatarios(client, buscado) {
    const [chats, contactos] = await Promise.all([client.getChats(), client.getContacts()]);
    const registros = [];

    for (const chat of chats) {
        const id = chat.id?._serialized;
        if (typeof id !== 'string' || !id || (!chat.isGroup && !idPersonal(id))) continue;
        registros.push({
            id,
            nombre: chat.name,
            tipo: chat.isGroup ? 'grupo' : 'contacto',
            actividad: Number.isFinite(chat.timestamp) && chat.timestamp > 0 ? chat.timestamp * 1000 : null,
            participantes: chat.groupMetadata?.participants?.length,
        });
    }
    for (const contacto of contactos) {
        const id = contacto.id?._serialized;
        if (contacto.isGroup || !idPersonal(id)) continue;
        const deAgenda = Boolean(normalizarNombre(contacto.name));
        registros.push({ id, nombre: deAgenda ? contacto.name : contacto.pushname, tipo: 'contacto', deAgenda });
    }

    const exactos = new Set();
    const parciales = new Set();
    for (const { id, nombre } of registros) {
        const normalizado = normalizarNombre(nombre);
        if (normalizado === buscado) exactos.add(id);
        else if (normalizado.includes(buscado)) parciales.add(id);
    }
    const exacta = exactos.size > 0;
    const coincidencias = exacta ? exactos : parciales;
    if (coincidencias.size === 0) return { candidatos: [], exacta };

    // Un mismo usuario puede figurar con un LID en el chat y con un ID telefónico en la agenda.
    const telefonosPorLid = new Map();
    if (registros.some(({ id, tipo }) => tipo === 'contacto' && esLid(id))) {
        const ids = [...coincidencias].filter(idPersonal);
        if (ids.length) {
            for (const { lid, pn } of await client.getContactLidAndPhone(ids)) {
                const telefono = telefonoDeId(pn);
                if (esLid(lid) && telefono) telefonosPorLid.set(lid, telefono);
            }
        }
    }
    const telefono = id => telefonoDeId(id) ?? telefonosPorLid.get(id);
    const identidad = id => telefono(id) ?? id;
    const identidades = new Set([...coincidencias].map(identidad));
    const candidatos = new Map();

    // Los chats se recorren primero para conservar su ID cuando también existe el contacto.
    for (const { id, deAgenda, nombre, tipo, actividad, participantes } of registros) {
        const clave = identidad(id);
        if (!identidades.has(clave)) continue;
        const existente = candidatos.get(clave);
        if (existente) {
            if (deAgenda || !normalizarNombre(existente.nombre)) existente.nombre = nombre;
        } else {
            candidatos.set(clave, { id, nombre, tipo, actividad, participantes, terminacionTelefono: telefono(id)?.slice(-4) });
        }
    }
    return { candidatos: [...candidatos.values()], exacta };
}

module.exports = { buscarDestinatarios, idPersonal, normalizarNombre };
