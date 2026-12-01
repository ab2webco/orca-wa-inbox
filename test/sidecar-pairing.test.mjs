#!/usr/bin/env node
/**
 * Ejercita la logica pura del sidecar: que hacer tras un cierre de socket, y como se
 * arma un mensaje de QR. Nada de esto abre un socket de verdad -docs/ENCARGO..#7
 * dice que probar el emparejamiento real necesita una cuenta y un telefono, eso es
 * T5- pero la DECISION de reconectar o no es codigo determinista y se prueba aca.
 *
 * La razon de separar esta logica en funciones puras (`decidirTrasCierre`,
 * `mensajeQr`, `qrVencido`): son las cuatro acciones distintas del usuario que
 * describe docs/ENCARGO-TRANSPORTE-UNICO.md §11 E2 -QR pendiente, sesion cerrada, sin
 * sesion y socket caido son motivos DISTINTOS, no un fallo generico- y un motivo
 * estable es contrato con el panel (bin/wa-read:126-131): cambiar el codigo lo
 * desincroniza en silencio.
 */
import { decidirTrasCierre, calcularEsperaMs, intentoTrasEvento, mensajeQr, qrVencido,
  tocaEmitirAlmacen, opcionesDeSocket, salidaTrasCierre, repetidosTrasCierre, MOTIVO,
  PARCHES_DE_LIBRETA, CIERRES_REPETIDOS_TOPE, CIERRES_VENTANA_MS,
  QR_ROTACION_MS, QR_VIGENCIA_MS, SALIDA, LATIDO_LINEA_MS, mensajeLatido,
  ALMACEN_LATIDO_MS, anotarLinea, LINEA_SECUNDARIA_ENV, CUENTA_PREVIA_ENV, rutaRegistro,
  authDeSocket, curarLinea, versionDeWhatsApp, consultarRestriccion, anotarRestriccion,
  decidirVigia, VIGIA_SIN_CONEXION_MS
} from '../sidecar/src/index.js'
import { crearCacheDeReintentos, crearRestriccion } from '../sidecar/src/envio.js'
import { crearRegistro, FALLO_DE_DESCIFRADO } from '../sidecar/src/registro.js'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { crearAlcance, LINEA_ENV, correr as correrAlcance } from '../sidecar/src/alcance.js'
import { PYTHON_ENV } from '../sidecar/src/herramienta.js'
import { abrirAlmacen, rutaAlmacen } from '../sidecar/src/almacen.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let fallos = 0
let pruebas = 0
function ok (nombre, condicion, detalle = '') {
  pruebas += 1
  if (condicion) return console.log(`  ok    ${nombre}`)
  fallos += 1
  console.log(`  FALLA ${nombre}${detalle ? ` — ${detalle}` : ''}`)
}

console.log('\nsidecar: motivos estables, todos distintos')
{
  const valores = Object.values(MOTIVO)
  ok('cada motivo tiene un codigo unico', new Set(valores).size === valores.length,
    JSON.stringify(valores))
  ok('los cuatro motivos de usuario existen',
    ['qr-pendiente', 'sesion-cerrada', 'sin-sesion', 'socket-caido']
      .every((m) => valores.includes(m)),
    JSON.stringify(valores))
}

console.log('\nsidecar: decidirTrasCierre por statusCode')
{
  // 401 = loggedOut: el usuario tiene que escanear un QR nuevo. Reconectar solo
  // reproduciria el mismo cierre en bucle.
  const cerrada = decidirTrasCierre(401, 1)
  ok('loggedOut (401) NO reconecta', cerrada.reconectar === false, JSON.stringify(cerrada))
  ok('y el motivo dice que hace falta sesion nueva',
    cerrada.motivo === MOTIVO.SESION_CERRADA, JSON.stringify(cerrada))

  // 500: Baileys lo usa para la sesion mala Y para un error pasajero del servidor
  // ("Stream Errored"). Borrar las credenciales al primero dejo la linea del dueno
  // pidiendo QR tras una actualizacion (2026-10-03): se reintenta, y solo se borran si
  // se repite seguido.
  const mala1 = decidirTrasCierre(500, 1, 1)
  ok('un 500 suelto reconecta con espera y NO borra las credenciales',
    mala1.reconectar === true && mala1.borrarCredenciales === false && mala1.esperaMs > 0,
    JSON.stringify(mala1))
  const malaTope = decidirTrasCierre(500, 4, CIERRES_REPETIDOS_TOPE + 1)
  ok('500 repetido pasado el tope: ahi si se borran',
    malaTope.reconectar === false && malaTope.borrarCredenciales === true &&
    malaTope.motivo === MOTIVO.SESION_CERRADA, JSON.stringify(malaTope))
  ok('un 401 borra al primero: WhatsApp cerro la sesion de verdad',
    decidirTrasCierre(401, 1, 1).borrarCredenciales === true)

  // 515 = restartRequired: Baileys lo pide tras el primer QR escaneado. Esperar aca
  // solo demora el emparejamiento sin ganar nada.
  const reinicio = decidirTrasCierre(515, 1)
  ok('restartRequired (515) reconecta de inmediato',
    reinicio.reconectar === true && reinicio.esperaMs === 0, JSON.stringify(reinicio))
  ok('con el motivo de reinicio, no el generico',
    reinicio.motivo === MOTIVO.REINICIO_REQUERIDO, JSON.stringify(reinicio))

  // 408: en esta version de Baileys, connectionLost Y timedOut comparten el mismo
  // codigo. Que el motivo no invente cual de los dos fue es la honestidad que pide
  // el encargo, no un detalle cosmetico.
  const caido = decidirTrasCierre(408, 1)
  ok('408 reconecta con espera, no de inmediato',
    caido.reconectar === true && caido.esperaMs > 0, JSON.stringify(caido))
  ok('con el motivo de socket caido', caido.motivo === MOTIVO.SOCKET_CAIDO,
    JSON.stringify(caido))

  // Un codigo que no se reconoce (o ninguno, el socket se cayo sin razon reportada)
  // reconecta igual: negar la reconexion por defecto deja una caida colgada para
  // siempre sobre un cierre que nadie prevfunciono a mano.
  const raro = decidirTrasCierre(999, 1)
  ok('un codigo desconocido reconecta igual, con backoff',
    raro.reconectar === true && raro.esperaMs > 0 && raro.motivo === MOTIVO.DESCONOCIDO,
    JSON.stringify(raro))
  const sinCodigo = decidirTrasCierre(undefined, 1)
  ok('sin statusCode tambien reconecta', sinCodigo.reconectar === true,
    JSON.stringify(sinCodigo))
}

console.log('\nsidecar: las credenciales muertas se tiran, no se reusan')
{
  // Medido en la maquina del dueno (2026-10-01): WhatsApp cerro la sesion con 401 y
  // `creds.json` se quedo con `me` puesto. Con `me`, Baileys 6.7.24 hace LOGIN y no
  // registro (lib/Socket/socket.js:157-162), asi que ningun reinicio podia producir un
  // QR: el mismo 401, para siempre. La credencial muerta hay que tirarla.
  const cerrada = decidirTrasCierre(401, 1)
  ok('un 401 pide borrar las credenciales', cerrada.borrarCredenciales === true,
    JSON.stringify(cerrada))
  // 500 es `badSession` cuando se repite: la sesion guardada ya no la reconoce WhatsApp,
  // y reconectar con ella es el mismo callejon que el 401. Uno suelto se reintenta.
  const mala = decidirTrasCierre(500, 1, CIERRES_REPETIDOS_TOPE + 1)
  ok('un 500 (badSession) repetido tambien', mala.borrarCredenciales === true &&
    mala.reconectar === false && mala.motivo === MOTIVO.SESION_CERRADA,
    JSON.stringify(mala))
  // Control: lo que se cura solo NO toca las credenciales. Borrarlas ante una caida de
  // red le pediria al dueno escanear un QR por un wifi que se corto.
  for (const codigo of [408, 515, 428, 503, 500, undefined]) {
    const d = decidirTrasCierre(codigo, 1)
    ok(`un ${codigo ?? 'cierre sin codigo'} no borra nada`, d.borrarCredenciales === false,
      JSON.stringify(d))
  }

  // El sidecar no borra la carpeta el mismo: sale con un codigo propio y el worker
  // reusa el MISMO desvincular del boton del panel, que ya espera a que el proceso
  // muera antes de borrar (una credencial a medias fue el "desvinculo y ya no conecta"
  // de produccion). Un codigo de salida es el contrato, y no la ultima linea de stdout,
  // porque el evento de salida del hijo puede llegar antes que su ultima linea.
  ok('los codigos de salida son distintos entre si',
    new Set(Object.values(SALIDA)).size === Object.values(SALIDA).length, JSON.stringify(SALIDA))
  ok('y ninguno se confunde con un exit 0 ni con un reventon (1)',
    Object.values(SALIDA).every((c) => Number.isInteger(c) && c > 1 && c < 126),
    JSON.stringify(SALIDA))
  ok('tras un 401 el sidecar sale con el codigo de credenciales muertas',
    salidaTrasCierre(cerrada) === SALIDA.CREDENCIALES_MUERTAS, String(salidaTrasCierre(cerrada)))
  ok('tras un cierre que reconecta no sale', salidaTrasCierre(decidirTrasCierre(408, 1)) === null,
    String(salidaTrasCierre(decidirTrasCierre(408, 1))))
}

console.log('\nsidecar: 403, 411 y 440 dejan de reintentar para siempre')
{
  // Antes caian en el "cualquier otro codigo reconecta" y reconectaban para siempre.
  // 440 (connectionReplaced) es otro cliente usando la misma sesion: reconectar le
  // quita la sesion al otro, el otro se la quita a este, y asi sin fin. 403 (forbidden)
  // y 411 (multideviceMismatch) no se curan reintentando. Cada uno con su motivo,
  // porque lo que el dueno tiene que hacer es distinto en cada uno.
  const casos = [
    [440, MOTIVO.SESION_REEMPLAZADA, 'sesion-reemplazada'],
    [403, MOTIVO.ACCESO_DENEGADO, 'acceso-denegado'],
    [411, MOTIVO.MULTIDISPOSITIVO, 'multidispositivo']
  ]
  for (const [codigo, motivo, texto] of casos) {
    ok(`${codigo}: tiene motivo propio (${texto})`, motivo === texto, String(motivo))
    const primero = decidirTrasCierre(codigo, 1, 1)
    ok(`${codigo}: la primera vez reintenta, con espera`,
      primero.reconectar === true && primero.esperaMs > 0 && primero.motivo === texto &&
      primero.borrarCredenciales === false, JSON.stringify(primero))
    const ultimo = decidirTrasCierre(codigo, 1, CIERRES_REPETIDOS_TOPE)
    ok(`${codigo}: hasta el tope sigue reintentando`, ultimo.reconectar === true,
      JSON.stringify(ultimo))
    const pasado = decidirTrasCierre(codigo, 1, CIERRES_REPETIDOS_TOPE + 1)
    ok(`${codigo}: pasado el tope se rinde, con su motivo`,
      pasado.reconectar === false && pasado.motivo === texto &&
      pasado.borrarCredenciales === false, JSON.stringify(pasado))
    ok(`${codigo}: y sale con el codigo de "me rendi", no con el de credenciales muertas`,
      salidaTrasCierre(pasado) === SALIDA.RENDIDO, String(salidaTrasCierre(pasado)))
  }

  // La cuenta NO la reinicia un 'open'. Un 440 es justo eso: conecta, el otro cliente
  // la reclama, cierra, reconecta, conecta... Si `open` la bajara -como baja `intento`-
  // el tope no se alcanzaria nunca.
  let previo = null
  let rendido = false
  for (let vuelta = 0; vuelta < 10 && !rendido; vuelta += 1) {
    previo = repetidosTrasCierre(previo, 440, 1000 * vuelta)
    rendido = decidirTrasCierre(440, 1, previo.veces).reconectar === false
  }
  ok('un 440 que vuelve tras cada conexion termina rindiendose', rendido,
    JSON.stringify(previo))

  // Y lo que no es repeticion no suma: otro codigo empieza de cero, y un 440 aislado
  // horas despues de otro no hereda la cuenta vieja.
  const a = repetidosTrasCierre({ codigo: 440, veces: 3, ts: 0 }, 408, 1000)
  ok('un codigo distinto empieza la cuenta de cero', a.veces === 1 && a.codigo === 408,
    JSON.stringify(a))
  const b = repetidosTrasCierre({ codigo: 440, veces: 3, ts: 0 }, 440,
    CIERRES_VENTANA_MS + 1)
  ok('el mismo codigo fuera de la ventana tambien', b.veces === 1, JSON.stringify(b))
  const c = repetidosTrasCierre({ codigo: 440, veces: 2, ts: 0 }, 440, 1000)
  ok('dentro de la ventana suma', c.veces === 3, JSON.stringify(c))

  // Control: lo que ya reconectaba sigue reconectando aunque se repita, porque se cura
  // solo (una red que se cae diez veces sigue siendo una red).
  ok('un 408 repetido no se rinde', decidirTrasCierre(408, 1, 50).reconectar === true)
}

console.log('\nsidecar: el latido que prueba que la linea sigue viva')
{
  // "Conectado" salia de la ultima foto guardada en storage, que no caduca nunca: con
  // el worker o el sidecar muertos, el panel seguia diciendo "conectado" una semana
  // despues. El latido es lo que permite caducarla.
  //
  // Cada linea de stdout es un `storage.set` del worker, y Orca mata al worker a los 64
  // sin confirmar: el latido es de a minuto, no de a segundo.
  ok('late cada minuto o mas, no cada segundo', LATIDO_LINEA_MS >= 60000,
    String(LATIDO_LINEA_MS))
  ok('y no mas seguido que los conteos del almacen, que ya tienen freno',
    LATIDO_LINEA_MS >= ALMACEN_LATIDO_MS, `${LATIDO_LINEA_MS} vs ${ALMACEN_LATIDO_MS}`)
  const m = mensajeLatido(true, 1758500000000)
  ok('el mensaje dice que es un latido', m.type === 'latido', JSON.stringify(m))
  ok('trae su marca de tiempo', m.ts === 1758500000000, JSON.stringify(m))
  ok('y si el socket esta abierto en ese momento', m.conectado === true &&
    mensajeLatido(false, 1).conectado === false, JSON.stringify(m))
  // Un latido no lleva nada de nadie: termina en storage, que lee el panel.
  ok('y nada mas', Object.keys(m).sort().join(',') === 'conectado,ts,type',
    JSON.stringify(m))
}

console.log('\nsidecar: el vigia sale cuando la linea lleva rato sin conexion')
{
  // Medido el 2026-11-30: el socket se cayo a las 19:16 y el proceso siguio vivo 17 h sin
  // reconectar. Apagar y encender el plugin lo curo: un proceso nuevo alcanza.
  const A = 'pn:15550000001'
  const t0 = 1_800_000_000_000
  const caida = { cuenta: A, conectado: false, desconectadoDesdeMs: t0, ultimoQrMs: null }
  ok('cinco minutos, ni mas ni menos que un tropiezo de red',
    VIGIA_SIN_CONEXION_MS === 5 * 60 * 1000, String(VIGIA_SIN_CONEXION_MS))
  ok('una linea vinculada sin conexion pasado el plazo sale',
    decidirVigia({ ...caida, ahoraMs: t0 + VIGIA_SIN_CONEXION_MS }).salir === true)
  ok('antes del plazo no: la reconexion de Baileys todavia esta en su turno',
    decidirVigia({ ...caida, ahoraMs: t0 + VIGIA_SIN_CONEXION_MS - 1 }).salir === false)
  ok('conectada nunca sale',
    decidirVigia({ ...caida, conectado: true, ahoraMs: t0 + 99 * VIGIA_SIN_CONEXION_MS })
      .salir === false)
  ok('sin linea vinculada no sale: esta esperando que escaneen el QR',
    decidirVigia({ ...caida, cuenta: null, ahoraMs: t0 + 99 * VIGIA_SIN_CONEXION_MS })
      .salir === false)
  ok('con un QR reciente tampoco: esta emparejando',
    decidirVigia({ ...caida, ultimoQrMs: t0 + 2 * VIGIA_SIN_CONEXION_MS,
      ahoraMs: t0 + 2 * VIGIA_SIN_CONEXION_MS + 1000 }).salir === false)
  ok('un QR viejo no la tapa',
    decidirVigia({ ...caida, ultimoQrMs: t0 - 1, ahoraMs: t0 + 2 * VIGIA_SIN_CONEXION_MS })
      .salir === true)
  ok('sin hora de caida no hay nada que medir',
    decidirVigia({ ...caida, desconectadoDesdeMs: null, ahoraMs: t0 + 99 * VIGIA_SIN_CONEXION_MS })
      .salir === false)
  ok('sale con su propio codigo, que no es 0, 1, 3 ni 4',
    SALIDA.SIN_CONEXION === 5, JSON.stringify(SALIDA))
  // El reloj que la mira existe y sale por `terminar`, que drena stdout antes de irse.
  const fuente = readFileSync(new URL('../sidecar/src/index.js', import.meta.url), 'utf8')
  ok('un reloj del sidecar le pregunta al vigia y sale con SIN_CONEXION',
    /decidirVigia\(\{[^}]*\}\)\.salir[\s\S]{0,400}terminar\(SALIDA\.SIN_CONEXION\)/.test(fuente))
}

console.log('\nsidecar: el backoff crece y tiene tope')
{
  const esperas = [1, 2, 3, 4, 5, 6, 7, 8].map(calcularEsperaMs)
  ok('cada intento espera igual o mas que el anterior',
    esperas.every((ms, i) => i === 0 || ms >= esperas[i - 1]), JSON.stringify(esperas))
  ok('el primer intento no espera cero (hay backoff desde el intento 1)',
    esperas[0] > 0, JSON.stringify(esperas))
  ok('esta acotado: no crece sin limite',
    esperas[esperas.length - 1] === esperas[esperas.length - 2], JSON.stringify(esperas))

  // Control: un 408 en el segundo intento espera mas que en el primero, aplicando
  // el mismo backoff que calcularEsperaMs.
  const primero = decidirTrasCierre(408, 1)
  const segundo = decidirTrasCierre(408, 2)
  ok('decidirTrasCierre usa el backoff creciente, no un valor fijo',
    segundo.esperaMs > primero.esperaMs,
    `intento 1 = ${primero.esperaMs}ms, intento 2 = ${segundo.esperaMs}ms`)
}

console.log('\nsidecar: el mensaje de QR')
{
  const ahora = Date.now()
  const m1 = mensajeQr('QR-DE-PRUEBA', 1, ahora)
  ok('trae type qr', m1.type === 'qr', JSON.stringify(m1))
  ok('trae el string del QR', m1.qr === 'QR-DE-PRUEBA', JSON.stringify(m1))
  ok('trae ts', typeof m1.ts === 'number' && m1.ts === ahora, JSON.stringify(m1))
  ok('trae el contador de rotacion', m1.rotation === 1, JSON.stringify(m1))

  const m2 = mensajeQr('OTRO-QR', 2, ahora + 20000)
  ok('la rotacion sube con cada QR nuevo', m2.rotation === 2, JSON.stringify(m2))
  ok('cada QR lleva su propio ts, no uno compartido', m2.ts !== m1.ts,
    `${m1.ts} vs ${m2.ts}`)
}

console.log('\nsidecar: el panel distingue un QR vencido de uno fresco')
{
  const ahora = Date.now()
  // Las edades se miden contra QR_VIGENCIA_MS y no contra un numero escrito aca: el
  // dia que el TTL cambie, la prueba tiene que seguir probando la regla y no el valor
  // viejo. Ese fue justamente el defecto — el panel vencia a los 20 s mientras Baileys
  // generaba uno nuevo cada 60, y mostraba "el codigo vencio" dos tercios del tiempo.
  ok('un QR recien emitido no esta vencido', qrVencido(ahora, ahora) === false)
  ok('uno de media vigencia tampoco',
    qrVencido(ahora - QR_VIGENCIA_MS / 2, ahora) === false)
  ok('uno mas viejo que la vigencia si',
    qrVencido(ahora - QR_VIGENCIA_MS - 1000, ahora) === true)
  ok('el TTL viaja con el mensaje, para que el panel no tenga que adivinarlo',
    mensajeQr('X', 1, ahora).ttlMs === QR_VIGENCIA_MS,
    JSON.stringify(mensajeQr('X', 1, ahora)))
  // Control: el mismo `ts`, evaluado en dos momentos, cambia de veredicto. Si esto
  // fuera constante, el helper estaria mirando otra cosa que no es el tiempo.
  const ts = ahora - QR_VIGENCIA_MS + 5000
  ok('control: el mismo ts vence mas tarde', qrVencido(ts, ahora) === false)
  ok('y ya esta vencido diez segundos despues', qrVencido(ts, ahora + 10000) === true)
}

console.log('\nsidecar: con el sidecar emitiendo cada rotacion, el panel nunca lo ve vencido')
{
  // Regresion del defecto medido en una instalacion viva: con QR_VIGENCIA_MS igual a
  // QR_ROTACION_MS (los dos en 60 s, el arreglo anterior de esta constante), el QR
  // aparecia vencido ~40 de cada ~92 s y una rotacion entera (la numero 4) ni
  // siquiera llego a storage. La causa: el QR anterior cumple su rotacion completa
  // justo cuando nace el siguiente, y CUALQUIER demora de entrega -el salto por
  // stdout, el storage.set, el sondeo de la vinculacion- lo empuja a "vencido"
  // antes de que el nuevo este disponible para pintarse.
  //
  // Simula al sidecar emitiendo un QR por rotacion con una demora de entrega tipica
  // (200 ms) y comprueba que, en el peor instante de cada ciclo -justo cuando nace
  // la rotacion siguiente, mas la demora-, el panel TODAVIA no encuentra vencido el
  // QR anterior. Con la vigencia vieja (== rotacion) esta prueba falla.
  const DEMORA_ENTREGA_MS = 200
  const ROTACIONES = 5
  var vencidoAlgunaVez = false
  for (let r = 1; r < ROTACIONES; r++) {
    const anterior = mensajeQr('QR-' + (r - 1), r, (r - 1) * QR_ROTACION_MS)
    const peorInstante = r * QR_ROTACION_MS + DEMORA_ENTREGA_MS
    if (qrVencido(anterior.ts, peorInstante, anterior.ttlMs)) vencidoAlgunaVez = true
  }
  ok('el QR de la rotacion anterior sigue vivo hasta que llega el siguiente',
    !vencidoAlgunaVez, `vencidoAlgunaVez=${vencidoAlgunaVez}`)

  // Y dentro de una misma rotacion, en cualquier instante que se lo mire: nunca
  // vencido mientras el sidecar sigue con vida y emitiendo a tiempo.
  var vencidoDentroDeCiclo = false
  for (let r = 0; r < ROTACIONES; r++) {
    const emitido = mensajeQr('QR-' + r, r + 1, r * QR_ROTACION_MS)
    for (let leidoEn = emitido.ts + DEMORA_ENTREGA_MS;
         leidoEn < emitido.ts + QR_ROTACION_MS; leidoEn += 2000) {
      if (qrVencido(emitido.ts, leidoEn, emitido.ttlMs)) vencidoDentroDeCiclo = true
    }
  }
  ok('y en ningun punto de su propia rotacion tampoco',
    !vencidoDentroDeCiclo, `vencidoDentroDeCiclo=${vencidoDentroDeCiclo}`)
}

console.log('\nsidecar: los conteos del almacen salen CON FRENO')
{
  // Cada mensaje `store` que sale por stdout termina en un `storage.set` del worker, y
  // Orca mata al worker a los 64 eventos sin confirmar. Es el mismo mecanismo que ya se
  // llevo puesto al worker una vez por lo hablador que es Baileys en stderr — y ahi el
  // sintoma no se parecia en nada a la causa: el panel se quedaba con un QR vencido
  // para siempre. Una cuenta ocupada emite varios `messages.upsert` por segundo durante
  // la sincronizacion inicial.
  ok('recien arrancado, el primer conteo sale',
    tocaEmitirAlmacen(0, ALMACEN_LATIDO_MS + 1) === true)
  ok('el siguiente, un segundo despues, NO sale',
    tocaEmitirAlmacen(100000, 101000) === false)
  ok('pero pasado el latido, si', tocaEmitirAlmacen(100000, 100000 + ALMACEN_LATIDO_MS) === true)
  // Un desalojo es lo unico que no se puede perder: si se pierde, el usuario se entera
  // cuando una fila sale sin cuerpo y sin explicacion (§11-F2).
  ok('y un desalojo sale SIEMPRE, aunque el freno este puesto',
    tocaEmitirAlmacen(100000, 101000, true) === true)
  ok('el freno es de decenas de segundos, no de milisegundos',
    ALMACEN_LATIDO_MS >= 10000, String(ALMACEN_LATIDO_MS))
}


console.log('\nsidecar: la lista de conversaciones tiene que poder LLEGAR')
{
  // El defecto medido en la cuenta viva: 296 grupos en el almacen y CERO directos. La
  // lista inicial de conversaciones no viene por `chats.upsert` -eso es una
  // conversacion NUEVA- sino por `messaging-history.set`, y Baileys 6.7.24 solo lo
  // emite cuando `shouldSyncHistoryMessage` contesta que si
  // (lib/Socket/chats.js:778-780 -> lib/Utils/process-message.js:150,168). Con la
  // opcion sin poner, `makeWASocket` la deriva de `syncFullHistory`
  // (lib/Socket/index.js:11-12), que vale false: el evento NUNCA se emite y poner el
  // escuchador no arregla nada.
  const o = opcionesDeSocket({ version: [2, 3000, 1], auth: {}, browser: ['Chrome', 'Chrome', ''] })
  ok('pide procesar el historial que el telefono manda',
    typeof o.shouldSyncHistoryMessage === 'function' &&
    o.shouldSyncHistoryMessage({ syncType: 3 }) === true,
    JSON.stringify(Object.keys(o)))
  // Y NO pide el archivo completo: `syncFullHistory` es otra cosa — viaja como
  // `requireFullSync` en el nodo de registro que Baileys manda al vincular
  // (`generateRegistrationNode`) y le pide al telefono que vuelque todo. Mas historia es un primer arranque mas lento y
  // mas texto ajeno en disco, que es justo lo que §11-F2 manda no acumular.
  ok('sin pedir el archivo completo de conversaciones ajenas',
    o.syncFullHistory === false, JSON.stringify(o.syncFullHistory))
  // `qrTimeout` es la ROTACION, no la vigencia que lee el panel: son dos numeros
  // distintos a proposito (QR_VIGENCIA_MS > QR_ROTACION_MS, ver su comentario) y
  // esta prueba es justo la que hubiera atrapado el defecto de igualarlos nunca.
  ok('el QR rota con el periodo de Baileys, no con la vigencia que lee el panel',
    o.qrTimeout === QR_ROTACION_MS, String(o.qrTimeout))
  ok('y la vigencia que viaja con cada QR es mayor que esa rotacion',
    QR_VIGENCIA_MS > QR_ROTACION_MS, `vigencia=${QR_VIGENCIA_MS} rotacion=${QR_ROTACION_MS}`)
}

console.log('\nsidecar: lo que el socket no descifra, los cierres de red y la version (baileys-mensajes, B)')
{
  // Un canal o una difusion no son conversaciones (`NO_ES_CONVERSACION`): descifrarlos solo
  // para tirarlos despues gasta trabajo y sesiones de Signal. Baileys los ignora en la
  // entrada con `shouldIgnoreJid` (lib/Socket/messages-recv.js).
  const o = opcionesDeSocket({ version: [2, 3000, 1], auth: {}, browser: [] })
  ok('el socket ignora canales y difusiones (estados incluidos)',
    typeof o.shouldIgnoreJid === 'function' && o.shouldIgnoreJid('123@newsletter') === true &&
    o.shouldIgnoreJid('status@broadcast') === true && o.shouldIgnoreJid('123@broadcast') === true)
  ok('y nunca una conversacion: directo, grupo, lid o @status',
    o.shouldIgnoreJid('573001112233@s.whatsapp.net') === false &&
    o.shouldIgnoreJid('120363000000000000@g.us') === false &&
    o.shouldIgnoreJid('199887766554433@lid') === false &&
    o.shouldIgnoreJid('573001112233@status') === false && o.shouldIgnoreJid(undefined) === false)

  // Con `true` (el defecto de Baileys) el dueno sale "en linea" todo el tiempo que el
  // plugin corre y su telefono puede dejar de avisarle. Con `false` Baileys manda
  // 'unavailable' al conectar (lib/Socket/chats.js) y recibir no cambia.
  ok('conectar no pone al dueno en linea',
    o.markOnlineOnConnect === false, String(o.markOnlineOnConnect))

  // 428 (connectionClosed) y 503 (unavailableService) son la red o el servidor: se
  // reconecta igual, pero el panel dice "socket caido" y no "desconocido".
  for (const codigo of [428, 503]) {
    const d = decidirTrasCierre(codigo, 1, 1)
    ok(`un cierre ${codigo} reconecta y se nombra socket caido`,
      d.reconectar === true && d.borrarCredenciales === false && d.motivo === MOTIVO.SOCKET_CAIDO,
      JSON.stringify(d))
  }

  // La version de WhatsApp Web: `fetchLatestBaileysVersion` va a GitHub sin plazo y cada
  // arranque la esperaba. Con plazo, una red lenta arranca con la que trae Baileys.
  const rapida = await versionDeWhatsApp(async () => ({ version: [2, 3000, 9], isLatest: true }), 200)
  ok('la version que contesta a tiempo es la que se usa',
    JSON.stringify(rapida) === JSON.stringify({ version: [2, 3000, 9], fuente: 'red' }), JSON.stringify(rapida))
  const inicio = Date.now()
  const lenta = await versionDeWhatsApp(() => new Promise((resolve) => setTimeout(
    () => resolve({ version: [2, 3000, 9], isLatest: true }), 2000)), 100)
  ok('una que no contesta a tiempo no frena el arranque: queda la de Baileys',
    lenta.version === undefined && lenta.fuente === 'por-defecto' && Date.now() - inicio < 1500,
    JSON.stringify(lenta))
  const fallida = await versionDeWhatsApp(async () => ({ version: [2, 3000, 1], isLatest: false }), 200)
  ok('y si la busqueda fallo (isLatest false) tambien',
    fallida.version === undefined && fallida.fuente === 'por-defecto', JSON.stringify(fallida))
  const rota = await versionDeWhatsApp(async () => { throw new Error('sin red') }, 200)
  ok('y si lanza, igual', rota.version === undefined && rota.fuente === 'por-defecto')
}

console.log('\nsidecar: los reintentos de Baileys 7 (getMessage, msgRetryCounterCache, llaves)')
{
  // El log de la linea decia `recv retry request, but message not available`: el
  // telefono del otro lado pedia reenviar algo nuestro y el socket no tenia de donde
  // sacarlo. Baileys 7 documenta `getMessage` para eso (lib/Types/Socket.d.ts) y un
  // `msgRetryCounterCache` que, si no se le pasa, nace de nuevo en cada socket: la cuenta
  // de reintentos se borraba en cada reconexion.
  const getMessage = async () => undefined
  const reintentos = crearCacheDeReintentos()
  const o = opcionesDeSocket({ version: [2, 3000, 1], auth: {}, browser: ['Chrome', 'Chrome', ''],
    getMessage, msgRetryCounterCache: reintentos })
  ok('el socket recibe getMessage', o.getMessage === getMessage)
  ok('y la cache de reintentos del proceso, la MISMA en cada reconexion',
    o.msgRetryCounterCache === reintentos)
  const sinNada = opcionesDeSocket({ version: [2, 3000, 1], auth: {}, browser: [] })
  ok('sin ellos no se inventa nada: Baileys pone los suyos',
    !('getMessage' in sinNada) && !('msgRetryCounterCache' in sinNada),
    JSON.stringify(Object.keys(sinNada)))

  let ahora = 1000
  const cache = crearCacheDeReintentos({ ttlMs: 500, ahora: () => ahora })
  cache.set('m1', 2)
  ok('la cache guarda y devuelve (la forma CacheStore de Baileys)', cache.get('m1') === 2)
  ahora = 1600
  ok('y olvida pasado su tiempo', cache.get('m1') === undefined)
  cache.set('m2', 1); cache.del('m2')
  ok('del borra', cache.get('m2') === undefined)
  cache.set('m3', 1); cache.flushAll()
  ok('flushAll vacia', cache.get('m3') === undefined)

  // Las llaves de signal pasan por `makeCacheableSignalKeyStore`, como pide Baileys 7, y
  // las credenciales son el MISMO objeto: `saveCreds` escribe ese objeto, y una copia
  // dejaria a Baileys actualizando algo que nadie guarda.
  const state = { creds: { me: { id: '573000000011:7@s.whatsapp.net' } }, keys: { get () {}, set () {} } }
  const vistos = []
  const envolver = (llaves, logger) => { vistos.push([llaves, logger]); return { envueltas: true } }
  const auth = authDeSocket(state, envolver, 'registro')
  ok('las llaves salen envueltas por la cache de Baileys',
    auth.keys?.envueltas === true && vistos[0]?.[0] === state.keys && vistos[0]?.[1] === 'registro')
  ok('y las credenciales son las mismas que guarda saveCreds', auth.creds === state.creds)
}

console.log('\nsidecar: el contador de intentos y el backoff al emparejar')
{
  ok('un cierre suma un intento', intentoTrasEvento(3, 'close') === 4)
  ok('conectar lo reinicia', intentoTrasEvento(7, 'open') === 0)
  // El caso que faltaba. Emparejando NO hay 'open' -es el estado al que todavia no se
  // llego- asi que si solo 'open' reinicia, el contador unicamente sube.
  ok('y un QR nuevo TAMBIEN lo reinicia', intentoTrasEvento(7, 'qr') === 0)
  ok('un evento cualquiera no lo toca', intentoTrasEvento(2, 'connecting') === 2)

  // Regresion del defecto medido en una instalacion viva (rotaciones 8..14, tres
  // cierres en cinco minutos). El ciclo real del emparejamiento es: se agota el lote
  // de refs que mando WhatsApp -> close -> reconecta -> llega un QR nuevo. Ese cierre
  // es el ciclo normal, no una caida.
  //
  // Sin el reset en 'qr', `intento` recorre 1,2,3,4,5,6... y `calcularEsperaMs` trepa
  // 1s, 2s, 4s, 8s, 16s, 30s: a partir del quinto ciclo la espera pasa el margen y el
  // QR se ve vencido el resto de CADA ciclo, empeorando cuanto mas tiempo lleva el
  // panel abierto. Que es exactamente "ahora sale siempre expirado".
  const MARGEN_MS = QR_VIGENCIA_MS - QR_ROTACION_MS
  let intento = 0
  let peorEspera = 0
  for (let ciclo = 0; ciclo < 12; ciclo += 1) {
    intento = intentoTrasEvento(intento, 'close')
    peorEspera = Math.max(peorEspera, calcularEsperaMs(intento))
    intento = intentoTrasEvento(intento, 'qr')
  }
  ok('doce ciclos de emparejamiento no agotan el margen de entrega',
    peorEspera < MARGEN_MS, `peor espera=${peorEspera}ms margen=${MARGEN_MS}ms`)

  // Y lo que el reset NO puede romper: una caida de verdad -cierres seguidos sin que
  // llegue ningun QR- tiene que seguir espaciando los reintentos.
  let caido = 0
  for (let i = 0; i < 6; i += 1) caido = intentoTrasEvento(caido, 'close')
  ok('pero una caida real sigue con backoff creciente hasta el tope',
    calcularEsperaMs(caido) === 30000, `intento=${caido} espera=${calcularEsperaMs(caido)}`)
}

console.log('\nsidecar: la libreta se PIDE, no se espera')
{
  // Las personas llegan por `resyncAppState` sobre estas colecciones. Corre en un solo
  // sitio de Baileys (`doAppStateSync`) que se auto-anula si no esta en
  // `SyncState.Syncing`, y a ese estado solo se entra dentro de la ventana de la
  // sincronizacion inicial. Si esa ventana no se completa, la libreta no se pide nunca
  // mas en esa sesion — y la lista sale con los grupos y CERO personas.
  //
  // Medido en la cuenta del dueno: 378 `app-state-sync-key-*` en disco y CERO
  // `app-state-sync-version-*`, con `accountSyncCounter` en 0.
  ok('estan las cinco colecciones de app state', PARCHES_DE_LIBRETA.length === 5,
    JSON.stringify(PARCHES_DE_LIBRETA))
  ok('incluye la libreta de contactos',
    PARCHES_DE_LIBRETA.includes('critical_unblock_low'), JSON.stringify(PARCHES_DE_LIBRETA))
  ok('y la lista de conversaciones',
    PARCHES_DE_LIBRETA.includes('regular_high') && PARCHES_DE_LIBRETA.includes('regular_low'),
    JSON.stringify(PARCHES_DE_LIBRETA))
  ok('la lista es inmutable: es un contrato con Baileys, no una preferencia',
    Object.isFrozen(PARCHES_DE_LIBRETA))
}

// ───────── L1: varias lineas, cada sidecar anota la suya ─────────
// El worker lanza un sidecar por linea. Solo el de la principal fija `linea_activa` (lo que
// leen los CLI sin `--line`); los demas se suman al conjunto de activas sin tocarla. Y cada
// uno le pregunta a `wa-scope` por el alcance de SU linea: sin eso, el de la segunda
// recibiria el mapa de la principal y no guardaria nada de lo suyo.
console.log('\nsidecar: L1 — cada linea anota la suya y pregunta por su alcance')
{
  const home = mkdtempSync(join(tmpdir(), 'wa-sidecar-lineas-'))
  const almacen = abrirAlmacen(rutaAlmacen({ HOME: home }))
  const A = 'pn:573000000001'
  const B = 'pn:573000000002'
  ok('el worker nombra la segunda linea por una variable estable',
    LINEA_SECUNDARIA_ENV === 'WA_SIDECAR_LINEA_SECUNDARIA', String(LINEA_SECUNDARIA_ENV))
  const principal = anotarLinea({ almacen, cuenta: A, env: {} })
  ok('sin la variable, el sidecar es la principal de siempre y fija la linea activa',
    principal.cambio === true && almacen.lineaActiva() === A, JSON.stringify(principal))
  const segunda = anotarLinea({ almacen, cuenta: B, env: { [LINEA_SECUNDARIA_ENV]: '1' } })
  ok('con la variable, se suma sin quitarle la principal a la otra',
    almacen.lineaActiva() === A &&
    JSON.stringify(almacen.lineasActivas()) === JSON.stringify([A, B]) && segunda.cambio === true,
    JSON.stringify({ segunda, l: almacen.lineasActivas() }))
  ok('volver a anotarla no es un cambio',
    anotarLinea({ almacen, cuenta: B, env: { [LINEA_SECUNDARIA_ENV]: '1' } }).cambio === false)
  // La secundaria se re-vincula con OTRO numero tras un QR nuevo: el sidecar nuevo no lo
  // sabe, el worker si, y se lo dice para que el numero viejo salga de las activas.
  const C = 'pn:573000000011'
  anotarLinea({ almacen, cuenta: C,
    env: { [LINEA_SECUNDARIA_ENV]: '1', [CUENTA_PREVIA_ENV]: B } })
  ok('con el numero que tenia, la secundaria reemplaza al suyo y no deja uno muerto',
    CUENTA_PREVIA_ENV === 'WA_SIDECAR_CUENTA_PREVIA' &&
    JSON.stringify(almacen.lineasActivas()) === JSON.stringify([A, C]),
    JSON.stringify(almacen.lineasActivas()))
  almacen.cerrar()
  rmSync(home, { recursive: true, force: true })

  const llamadas = []
  let linea = null
  const alcance = crearAlcance({ toolsDir: '/herramientas', linea: () => linea,
    ejecutar: (cmd, args, env) => { llamadas.push({ args, linea: env?.[LINEA_ENV] }); return '[]' } })
  alcance.refrescar(true)
  ok('sin numero todavia, no nombra ninguna linea', llamadas.length > 0 &&
    llamadas.every((l) => l.linea === undefined), JSON.stringify(llamadas))
  linea = B
  llamadas.length = 0
  alcance.refrescar(true)
  ok('con su numero, cada consulta a wa-scope nombra SU linea', llamadas.length > 0 &&
    llamadas.every((l) => l.linea === B), JSON.stringify(llamadas))
  ok('la variable es la misma que leen los CLI', LINEA_ENV === 'WA_INBOX_LINEA', String(LINEA_ENV))
}


// ───────── linea-fuera-de-lista: el latido devuelve la linea al conjunto ─────────
// Si algo la saco del conjunto de activas con el sidecar vivo y conectado (la carrera de
// dos sidecars al reiniciar Orca), nadie la juzgaba. Cada latido la vuelve a poner: la
// secundaria al final, la principal primera y con `linea_activa`. Solo conectada: un
// sidecar que todavia no sabe su numero, o que esta reconectando, no anota nada.
console.log('\nsidecar: linea-fuera-de-lista — el latido vuelve a poner su linea')
{
  const home = mkdtempSync(join(tmpdir(), 'wa-sidecar-curar-'))
  const almacen = abrirAlmacen(rutaAlmacen({ HOME: home }))
  const A = 'pn:573000000001'
  const B = 'pn:573000000002'
  const secundaria = { [LINEA_SECUNDARIA_ENV]: '1' }
  anotarLinea({ almacen, cuenta: A, env: {} })
  // Lo que dejo la carrera: el sidecar de B late y esta conectado, y su linea no esta.
  ok('sin numero todavia no anota nada',
    curarLinea({ almacen, cuenta: null, conectado: true, env: secundaria }) === false &&
    JSON.stringify(almacen.lineasActivas()) === JSON.stringify([A]))
  ok('reconectando no anota nada',
    curarLinea({ almacen, cuenta: B, conectado: false, env: secundaria }) === false &&
    JSON.stringify(almacen.lineasActivas()) === JSON.stringify([A]))
  const curada = curarLinea({ almacen, cuenta: B, conectado: true, env: secundaria })
  ok('conectada y fuera del conjunto, la secundaria vuelve al final sin tocar la principal',
    curada === true && JSON.stringify(almacen.lineasActivas()) === JSON.stringify([A, B]) &&
    almacen.lineaActiva() === A, JSON.stringify({ curada, l: almacen.lineasActivas() }))
  ok('ya en el conjunto, el latido no escribe nada',
    curarLinea({ almacen, cuenta: B, conectado: true, env: secundaria }) === false)
  almacen.anotarActivas([B])
  const principal = curarLinea({ almacen, cuenta: A, conectado: true, env: {} })
  ok('la principal vuelve primera y sigue siendo la principal',
    principal === true && JSON.stringify(almacen.lineasActivas()) === JSON.stringify([A, B]) &&
    almacen.lineaActiva() === A, JSON.stringify(almacen.lineasActivas()))
  almacen.cerrar()
  rmSync(home, { recursive: true, force: true })

  // Va en el reloj de cada segundo, junto al latido de la linea, con su conexion.
  const fuente = readFileSync(new URL('../sidecar/src/index.js', import.meta.url), 'utf8')
  const reloj = fuente.slice(fuente.indexOf('const salidaTimer = setInterval'),
    fuente.indexOf('}, ENVIO_LATIDO_MS)'))
  ok('el reloj del latido cura la linea con su cuenta y su conexion',
    /almacen\.latir\(/.test(reloj) && /curarLinea\(\{ almacen, cuenta, conectado \}\)/.test(reloj),
    reloj.slice(0, 200))
}

console.log('\nWAINBOX-43: el sidecar vence los pendientes y los cuenta en store')
{
  const fuente = readFileSync(new URL('../sidecar/src/index.js', import.meta.url), 'utf8')
  const latido = fuente.slice(fuente.indexOf('const latirLinea = () => {'),
    fuente.indexOf('latirLinea()\n'))
  ok('el latido de la linea vence los pendientes', /almacen\.vencerSinDescifrar\(/.test(latido),
    latido.slice(0, 200))
  const reporte = fuente.slice(fuente.indexOf('function reportarAlmacen'),
    fuente.indexOf('function reportarAlmacen') + 600)
  ok('store lleva los conteos de pendientes e ilegibles',
    /almacen\.conteoSinDescifrar\(/.test(reporte), reporte.slice(0, 300))
  ok('el stub guardado se anota en el registro, con el motivo y el pedido',
    /stubSinDescifrar\(/.test(fuente) && /requestId:/.test(fuente))
}

console.log('\nsidecar: lo que no se pudo descifrar queda dicho, sin contenido')
{
  const dir = mkdtempSync(join(tmpdir(), 'registro-'))
  try {
    const ruta = join(dir, 'logs', 'pn-1.log')
    const motivos = []
    const r = crearRegistro({ ruta, alFallarDescifrado: (m) => motivos.push(m),
      ahora: () => new Date('2026-01-01T00:00:00Z') })
    ok('tiene la forma de pino que Baileys espera',
      typeof r.child === 'function' && r.child({ class: 'baileys' }) === r &&
      ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].every((n) => typeof r[n] === 'function') &&
      typeof r.level === 'string')
    r.error({ key: { remoteJid: '111@lid', id: 'ABC', participant: undefined },
      err: new Error('No matching sessions found for message'),
      node: { content: 'CIFRADO-SECRETO' } }, FALLO_DE_DESCIFRADO)
    ok('cuenta el fallo con su motivo', motivos.length === 1 &&
      motivos[0] === 'No matching sessions found for message', JSON.stringify(motivos))
    const texto = existsSync(ruta) ? readFileSync(ruta, 'utf8') : ''
    const fila = texto ? JSON.parse(texto.trim().split('\n')[0]) : {}
    ok('escribe el motivo, el id y el chat', fila.err === 'No matching sessions found for message' &&
      fila.id === 'ABC' && fila.chat === '111@lid' && fila.at === '2026-01-01T00:00:00.000Z', texto)
    ok('nunca escribe el nodo cifrado', !texto.includes('CIFRADO-SECRETO'), texto)
    // WAINBOX-43: el stub guardado como pendiente se anota con el id del pedido de
    // reenvio, para cruzarlo con la respuesta del telefono. Sin cuerpo.
    const antes = readFileSync(ruta, 'utf8').length
    r.warn({ key: { id: 'STUB-1', remoteJid: '111@lid' }, err: 'Bad MAC', requestId: 'REQ-9' },
      'undecryptable message stored as pending')
    const stubLinea = JSON.parse(readFileSync(ruta, 'utf8').slice(antes).trim())
    ok('el stub pendiente queda anotado con su motivo y su pedido de reenvio',
      stubLinea.id === 'STUB-1' && stubLinea.err === 'Bad MAC' && stubLinea.solicitud === 'REQ-9',
      JSON.stringify(stubLinea))
    writeFileSync(ruta, texto)
    r.debug({ msgAttrs: { id: 'X' } }, 'recv message')
    r.info('connected to WA')
    r.debug({ key: { id: 'DEF', remoteJid: '111@lid' } }, 'received unavailable message, acked and requested resend from phone')
    const lineas = readFileSync(ruta, 'utf8').trim().split('\n')
    ok('calla el ruido de cada stanza y anota el reenvio desde el telefono',
      lineas.length === 2 && JSON.parse(lineas[1]).id === 'DEF', lineas.join('\n'))
    writeFileSync(ruta, 'x'.repeat(50))
    const chico = crearRegistro({ ruta, maxBytes: 10 })
    chico.warn('otro aviso')
    ok('rota el archivo cuando pasa el tope', existsSync(`${ruta}.1`) &&
      readFileSync(ruta, 'utf8').includes('otro aviso'))
    const roto = crearRegistro({ ruta: join(dir, 'archivo', 'no', 'dir'), alFallarDescifrado: () => {} })
    writeFileSync(join(dir, 'archivo'), 'no soy carpeta')
    let reviento = null
    try { roto.error({ err: new Error('x') }, FALLO_DE_DESCIFRADO) } catch (e) { reviento = e }
    ok('un registro que no se puede escribir no tumba la linea', reviento === null, String(reviento))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  ok('el registro vive fuera de wa-auth, uno por linea',
    rutaRegistro('/datos/plugin/wa-auth/pn-573000000001') === '/datos/plugin/sidecar-logs/pn-573000000001.log',
    String(rutaRegistro('/datos/plugin/wa-auth/pn-573000000001')))
  const registro = crearRegistro({ ruta: '/nunca/se/escribe.log' })
  const o = opcionesDeSocket({ version: [2, 3000, 1], auth: {}, browser: ['Chrome', 'Chrome', ''], logger: registro })
  ok('el socket recibe ese registro y no el pino de fabrica a stdout', o.logger === registro)
}

// En Windows `wa-scope` no arranca por su shebang (spawn ENOENT): el sidecar lo corre con
// el interprete que el worker le paso por env. Aca el "interprete" es este mismo Node y la
// herramienta un guion de Node, asi que se ve el mando de verdad corriendo.
console.log('\nsidecar: en Windows wa-scope corre con el interprete que paso el worker')
{
  const dir = mkdtempSync(join(tmpdir(), 'wa-alcance-win-'))
  try {
    const herramienta = join(dir, 'wa-scope')
    writeFileSync(herramienta, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
    const env = { ...process.env, [PYTHON_ENV]: JSON.stringify([process.execPath]) }
    let salida = null
    try { salida = correrAlcance(herramienta, ['list', '--json'], env, 'win32') } catch (e) { salida = String(e.code ?? e) }
    ok('win32: wa-scope corre con el interprete delante y recibe sus argumentos',
      salida === JSON.stringify(['list', '--json']), String(salida))
    let directo = null
    try { correrAlcance(herramienta, ['list'], env, 'darwin') } catch (e) { directo = e.code }
    ok('darwin: se lanza como siempre, por su ruta (aca sin permiso de ejecucion: EACCES)',
      directo === 'EACCES', String(directo))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('\nWAINBOX-75: al abrir se consulta la restriccion de la linea, una vez cada cosa')
{
  // TC-3: las dos consultas de Baileys, una vez cada una, y su resultado emitido.
  const llamadas = { bloqueo: 0, cupo: 0 }
  const fin = new Date(1_800_000_000_000 + 3_600_000)
  const sock = {
    async fetchAccountReachoutTimelock () {
      llamadas.bloqueo += 1
      return { isActive: true, timeEnforcementEnds: fin, enforcementType: 'BIZ_QUALITY' }
    },
    async fetchNewChatMessageCap () {
      llamadas.cupo += 1
      return { total_quota: 20, used_quota: 5, capping_status: 'NONE' }
    }
  }
  const emitidos = []
  const errores = []
  const restriccion = crearRestriccion({ ahora: () => 1_800_000_000_000 })
  await consultarRestriccion({ sock, restriccion, emitir: (m) => emitidos.push(m),
    emitirError: (code, detail) => errores.push({ code, detail }) })
  ok('cada consulta se hace exactamente una vez',
    llamadas.bloqueo === 1 && llamadas.cupo === 1, JSON.stringify(llamadas))
  ok('y su resultado sale como restriccion',
    emitidos.some((m) => m.type === 'restriccion' && m.origen === 'bloqueo' && m.activa === true &&
      m.hasta === fin.getTime()) &&
    emitidos.some((m) => m.type === 'restriccion' && m.origen === 'cupo' && m.restante === 15),
    JSON.stringify(emitidos))
  ok('sin errores', errores.length === 0, JSON.stringify(errores))

  // TC-4: una consulta que falla no tumba la sesion: se dice con su codigo, sin el jid.
  const emitidos2 = []
  const errores2 = []
  let otra = 0
  await consultarRestriccion({
    sock: {
      async fetchAccountReachoutTimelock () { throw new Error('fallo 573001112233@s.whatsapp.net') },
      async fetchNewChatMessageCap () { otra += 1; return { total_quota: 3, used_quota: 0 } }
    },
    restriccion: crearRestriccion(),
    emitir: (m) => emitidos2.push(m),
    emitirError: (code, detail) => errores2.push({ code, detail })
  })
  ok('una consulta que falla emite restriccion-sin-leer',
    errores2.length === 1 && errores2[0].code === 'restriccion-sin-leer', JSON.stringify(errores2))
  ok('sin el numero de nadie en el detalle', !/573001112233/.test(errores2[0]?.detail ?? ''),
    errores2[0]?.detail)
  ok('y la otra consulta sigue', otra === 1 && emitidos2.some((m) => m.origen === 'cupo'))

  // Un socket sin las consultas (Baileys 6) no es un error.
  const errores3 = []
  await consultarRestriccion({ sock: {}, restriccion: crearRestriccion(), emitir: () => {},
    emitirError: (code) => errores3.push(code) })
  ok('un socket sin las consultas no se queja', errores3.length === 0, JSON.stringify(errores3))

  // Lo que se emite tambien queda en el almacen de la linea: `wa-scope doctor` lo lee alla.
  const home = mkdtempSync(join(tmpdir(), 'wa-restriccion-'))
  const almacen = abrirAlmacen(rutaAlmacen({ HOME: home }))
  anotarRestriccion({ almacen, cuenta: 'pn:15550004444',
    mensaje: emitidos.find((m) => m.origen === 'bloqueo') })
  const guardado = JSON.parse(almacen.con.prepare('select value from store_meta where key=?')
    .get('restriccion@pn:15550004444')?.value ?? 'null')
  ok('el bloqueo queda en el almacen, por linea',
    guardado?.bloqueo?.activa === true && guardado.bloqueo.hasta === fin.getTime(),
    JSON.stringify(guardado))
  almacen.cerrar()
  rmSync(home, { recursive: true, force: true })

  // Y el cableado: el `open` consulta, `connection.update` lee el bloqueo, y se escucha el
  // cupo. Sin esto la funcion pura existiria y nadie la llamaria.
  const fuente = readFileSync(new URL('../sidecar/src/index.js', import.meta.url), 'utf8')
  const alAbrir = fuente.slice(fuente.indexOf("if (connection === 'open') {"),
    fuente.indexOf("if (connection === 'connecting') {"))
  ok('el open consulta la restriccion', /consultarRestriccion\(/.test(alAbrir), alAbrir.slice(0, 200))
  ok('connection.update lee reachoutTimeLock', /reachoutTimeLock/.test(fuente))
  ok('y se escucha message-capping.update', /sock\.ev\.on\('message-capping\.update'/.test(fuente))
  const latido = fuente.slice(fuente.indexOf('const latirLinea = () => {'),
    fuente.indexOf('latirLinea()\n'))
  ok('el latido de la linea vence la restriccion', /restriccion\.revisar\(/.test(latido),
    latido.slice(0, 200))
  ok('el drenado pasa la compuerta', /restringida: \(\) => restriccion\.activa\(\)/.test(fuente))
}

console.log(`\n${pruebas - fallos}/${pruebas} en verde`)
process.exit(fallos ? 1 : 0)
