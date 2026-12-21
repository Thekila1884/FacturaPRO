# Plan de modo offline · FacturaPro Desktop

## Objetivo
Trabajar sin internet (leer y crear facturas, clientes y contratos) y sincronizar con Supabase al recuperar la conexión.

## Motor de datos local
- SQLite embebido con `node:sqlite` (Node 22) en el proceso local de FacturaPro.
- Archivo en `app.getPath('userData')/facturapro.db` (cifrado en disco recomendado).

## Esquema propuesto
- Tablas espejo por entidad, guardando el JSON original y su `empresa_id`:
  `companies`, `memberships`, `issuer`, `clients`, `invoices`, `contracts`, `contract_charges`, `contract_payments`, `settings`.
- `outbox`: operaciones pendientes (`id`, `empresa_id`, `table`, `method`, `path`, `payload`, `created_at`, `attempts`, `status`).
- `sync_state`: última sincronización, versión del esquema y sesión guardada.

## Lectura
1. Intentar Supabase.
2. Si falla la red, servir desde SQLite (con aviso "modo sin conexión" en la interfaz).
3. Tras cada lectura correcta, actualizar el espejo local.

## Escritura
1. Guardar en SQLite.
2. Encolar en `outbox` y marcar el registro como "pendiente de sincronizar".
3. Al volver online, reproducir la cola en orden con clave de idempotencia.

## Conflictos
- **Numeración de facturas:** offline se usa un número temporal `LOCAL-<uuid>`. Al sincronizar, el servidor asigna el correlativo real y actualiza referencias. Si el número ya existe, se muestra conflicto para resolver manualmente.
- **Facturas y pagos:** comparación por `updatedAt`; si cambiaron en ambos lados, se conserva el del servidor y se muestra el conflicto.
- **Clientes y contratos:** last-write-wins por `updatedAt` con registro de auditoría local.

## Sesión offline
- Guardar el refresh token de Supabase cifrado con `safeStorage` de Electron.
- Permitir abrir la app sin red solo si hay una sesión guardada válida y no expirada.

## Fases
- **2a · Lectura offline:** espejo SQLite de solo lectura y banner de modo offline.
- **2b · Escritura offline:** outbox y estados "pendiente de sincronizar".
- **2c · Sincronización:** reproducción de la cola, resolución de conflictos y aviso al usuario.

## Decisiones pendientes
1. ¿Qué módulos admiten escritura offline desde el inicio? (recomendado: facturas, clientes y contratos; no el panel de plataforma).
2. ¿Se acepta la renumeración al sincronizar?
3. ¿Cifrar la base local además de la sesión?
