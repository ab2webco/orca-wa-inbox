# Line without a connection: self-heal and tell the owner (WAINBOX-126)

## Objective

On 2026-11-30 at 19:16 the sidecar of the principal line lost its WhatsApp connection and
never got it back. The process stayed alive with no open socket for about 17 hours. Nothing
was captured and nobody was told, until the owner toggled the plugin by hand. A toggle fixed
it, so a fresh process is enough.

None of the existing incidents fired. The tick kept running, and with no messages coming in
there was nothing unreviewed, so the line looked healthy.

## Scope

1. **Self-heal (sidecar).** When a linked line has had no open socket for
   `VIGIA_SIN_CONEXION_MS` (5 min), and it is not pairing (no QR shown in that window), the
   sidecar exits with a new code, `SALIDA.SIN_CONEXION` (5). The worker classifies that exit
   as a crash and relaunches it through the existing `decidirReinicio` path. That path has a
   cap, which resets after 2 min of stable life.
2. **Owner notice (health → incident).**
   - The sidecar records since when its line is disconnected:
     `sidecar_desconectado@<cuenta>` in `store_meta`, cleared when it connects.
   - `wa-scope lineas-salud` reports `sin_conexion_hace_s` for each line:
     - the heartbeat age, when the heartbeat is older than 180 s;
     - the time since the disconnect, when the sidecar says it is disconnected;
     - otherwise null.
   - `lineasSinAtender` turns that into the `sin-conexion` motive once it passes
     `LINEA_QUIETA_S`. The motive does not launch a tick, since a tick cannot reconnect a
     socket.
   - The existing incident flow sends the notice after 10 min: an Orca notification, and a
     WhatsApp message through any line that can reach the owner. It sends `recuperada` when
     the line comes back.

Out of scope: lines that were never linked or are pairing, and the panel UI. The panel
already shows the sidecar connection state.

## Checklist

- [x] W1 `decidirVigia` (pure) + `SALIDA.SIN_CONEXION` in the sidecar, wired into a 60 s timer
- [x] W2 `SIDECAR_SALIDA.SIN_CONEXION` in the worker; `clasificarSalida` → crash with motive
      `sidecar-sin-conexion`, relaunched
- [x] W3 `almacen.latir` records/clears `sidecar_desconectado@<cuenta>`
- [x] W4 `wa_store.desconectada_desde` + `sin_conexion_hace_s` in `lineas-salud`
- [x] W5 `lineasSinAtender` → `sin-conexion`; no tick launched for it; incident texts es/en/pt

## Acceptance criteria

- A linked line that has been disconnected for 5 min, and is not pairing, exits with code
  5, and the worker relaunches it.
- A line that is pairing, or that reconnects within 5 min, does not exit.
- `lineas-salud` reports `sin_conexion_hace_s` for a line whose sidecar says it is
  disconnected, or whose heartbeat is stale. A healthy line gets null.
- A line in `sin-conexion` for 10 more min produces an owner incident in es/en/pt. When the
  line recovers, it produces `recuperada`.

## Checks

`node test/sidecar-pairing.test.mjs`, `node test/almacen.test.mjs`,
`node test/worker.test.mjs`, `scripts/check-casos` (lineas-salud section), all with
`PYTHONDONTWRITEBYTECODE=1`. There is no panel change, so no screenshots.
