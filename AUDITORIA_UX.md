# Auditoría UX/UI · FacturaPro

**Fecha:** 14 de diciembre de 2026
**Alcance:** aplicación web FacturaPro (`facturacionLocal`), roles propietario/administrador y miembro.
**Método:** ⚠️ Ejecución degradada en un solo contexto. La skill **Impeccable** se cargó manualmente desde su copia local (`sistemadegestion/.opencode/skills/impeccable/SKILL.md`, v4.13.8) porque no está instalada como skill en la sesión; el *Assessment B* se hizo con **Playwright** (Chromium headless) en lugar del detector/overlay oficial, que no está disponible aquí. No se modificó código de la aplicación.
**Entorno de prueba:** servidor local de FacturaPro con Supabase simulado y datos de prueba (nunca producción). Usuarios: `admin@example.test` (propietario + plataforma) y `member@example.test` (miembro), empresa `legacy-company`.

---

## 1. Resumen del proyecto

**Stack**
- Frontend: HTML único + JavaScript vanilla, Tailwind CSS compilado localmente, iconos Lucide.
- Backend: API REST propia en Node (`server.mjs`), desplegada en Vercel (`api/index.mjs`).
- Datos y autenticación: Supabase (Postgres + Auth), almacenamiento S3 opcional.
- Correos: Resend.
- No hay router de URL: la navegación es por pestañas (`switchTab`).

**Módulos actuales (12):** Inicio · Generador y Ajustes · Historial y Facturas · Clientes · Reportes · Por cobrar · Métodos de pago · Cobros de clientes · Contratos · Planes · Equipo · Mejoras.

**Roles observados**
| Rol | Puede ver |
|---|---|
| `owner` / `admin` | Todos los módulos, incluidos Equipo y Cobros de clientes (si es administrador de plataforma). |
| `member` | Todos menos **Equipo** y **Cobros de clientes**. |
| Administrador de plataforma (por correo) | Cobros de clientes (empresas, integración de pagos, contratos y facturas de servicio). |

---

## 2. Mapa de módulos

### Actual
```
PRINCIPAL      Inicio · Generador y Ajustes · Historial y Facturas
COMERCIAL      Clientes · Reportes · Por cobrar
ADMINISTRACIÓN Métodos de pago · Cobros de clientes · Contratos · Planes · Equipo
SISTEMA        Mejoras
```

### Propuesto
```
OPERACIÓN      Inicio · Nueva factura · Historial y Facturas
COMERCIAL      Clientes · Reportes · Por cobrar
PAGOS          Contratos · Planes · Métodos de pago · Cobros de clientes
ORGANIZACIÓN   Equipo
SISTEMA        Ajustes del emisor · Mejoras
```

**Por qué**
- **Generador y Ajustes** hace demasiadas cosas: emisión de facturas, datos del emisor y configuración de métodos de pago. Conviene separarlo en *Nueva factura* y *Ajustes*.
- Agrupar todo lo de pagos/cobros en **Pagos** (hoy está repartido entre Administración y el editor).
- **Equipo** es organización, no administración de pagos: merece su grupo.
- **Mejoras** deja de ser el único elemento de “Sistema”.

---

## 3. Design Health Score (Nielsen)

| # | Heurística | Puntaje | Problema clave |
|---|---|---|---|
| 1 | Visibilidad del estado | 2 | No hay indicador del módulo actual en móvil; cargas sin feedback en varias vistas |
| 2 | Lenguaje del mundo real | 3 | Buena terminología de facturación panameña |
| 3 | Control y libertad | 3 | Confirmaciones de borrado correctas; sidebar móvil no cierra con Escape |
| 4 | Consistencia y estándares | 2 | Nombres y exportaciones inconsistentes; permisos desiguales |
| 5 | Prevención de errores | 2 | Se guarda una factura vacía; pocas validaciones visibles |
| 6 | Reconocer antes que recordar | 2 | Campos sin etiqueta, formularios largos, poca ayuda contextual |
| 7 | Flexibilidad y eficiencia | 3 | Atajos y filtros en varias tablas; faltan orden/paginación en otras |
| 8 | Diseño estético y minimalista | 3 | Buena base visual; contraste bajo y páginas muy largas |
| 9 | Recuperación de errores | 3 | Mensajes de error claros en los flujos probados |
| 10 | Ayuda y documentación | 3 | Textos de ayuda en formularios; falta ayuda global |
| **Total** | | **26/40** | **Acceptable** |

---

## 4. Hallazgos

> Prioridad: **P1** = alto impacto, **P2** = medio, **P3** = baja. Esfuerzo: **S** (< ½ día), **M** (1–3 días), **L** (> 3 días).

### P1 · Alto impacto

**F1 · Guardar factura sin datos**
- **Pantalla:** Generador y Ajustes · roles: admin y member.
- **Problema:** con el cliente vacío y sin líneas, «Guardar Factura» crea una factura (`FAC-0002`) en lugar de validar.
- **Evidencia:** `capturas/task-invoice-empty-validation.png`, `capturas/task-invoice-saved.png`.
- **Heurística:** 5 (prevención de errores).
- **Solución:** exigir cliente y al menos una línea con descripción y monto > 0, tanto en el cliente como en el servidor.
- **Esfuerzo:** S.

**F2 · Generador con 17 controles sin etiqueta accesible**
- **Pantalla:** Generador y Ajustes · ambos roles.
- **Problema:** `inv-number`, `inv-status`, `inv-date`, `inv-due-date`, `inv-payment-terms`, `client-name/ruc/dv/phone/email/address`, los 3 campos de línea, `discount-type/value` y `inv-notes` no tienen `<label for>` ni `aria-label`.
- **Evidencia:** `capturas/admin-desktop-editor.png`.
- **Heurística:** 4, 6 (accesibilidad).
- **Solución:** asociar cada campo con su etiqueta (`for`/`id` o `aria-label`).
- **Esfuerzo:** M.

**F3 · Contraste insuficiente en textos y botones clave**
- **Pantalla:** Global (sidebar, Inicio, Editor, Planes).
- **Problema:** varios textos quedan bajo WCAG AA (4.5:1):
  - Enlaces verdes «Ver planes» **2.24**, «Administrar equipo» **2.99**, «Solicitar este plan» **2.24**.
  - «Exento todos» **1.42**, «Aplica 7%» **3.77**.
  - Botones primarios verdes (Guardar Factura, Registrar pago, Imprimir/PDF) **3.77** con texto blanco.
  - Navegación inactiva del sidebar **3.77** y etiquetas de grupo **4.24**.
  - Pie legal de la factura **2.56** (11 px).
- **Evidencia:** `capturas/admin-desktop-home.png`, `capturas/admin-desktop-editor.png`, `capturas/admin-desktop-plans.png`.
- **Heurística:** 8; accesibilidad.
- **Solución:** usar `emerald-700` para texto/botones verdes, subir los grises del sidebar (`slate-300/400`) y el pie de factura a `slate-500`.
- **Esfuerzo:** M.

**F4 · Permisos inconsistentes para el rol miembro**
- **Pantalla:** Métodos de pago y Contratos · rol member.
- **Problema:** un miembro puede editar los datos de pago del emisor y crear contratos, mientras Equipo y Cobros están ocultos. No hay una política clara.
- **Evidencia:** `capturas/member-desktop-payments.png`, `capturas/member-desktop-contracts.png`; prueba: el valor editado persistió y se creó un contrato.
- **Heurística:** 4, 5.
- **Solución:** definir la política (p. ej. solo owner/admin para datos del emisor y contratos) y validarla en el servidor además de la interfaz.
- **Esfuerzo:** M.

**F5 · En móvil no se sabe en qué módulo estás**
- **Pantalla:** Móvil · todos los módulos.
- **Problema:** la navegación vive en el menú deslizable y el header no muestra el módulo activo; al cerrar el menú se pierde la ubicación.
- **Evidencia:** `capturas/admin-mobile-home.png`.
- **Heurística:** 1, 6.
- **Solución:** mostrar el título del módulo (o breadcrumb) en el header móvil.
- **Esfuerzo:** S.

### P2 · Medio

**F6 · «Generador y Ajustes» concentra demasiadas tareas**
- **Pantalla:** Generador y Ajustes · ambos roles.
- **Problema:** emisión de factura + datos del emisor + configuración de pagos en un solo módulo de ~1.900–3.700 px.
- **Evidencia:** `capturas/admin-desktop-editor.png`, `capturas/admin-mobile-editor.png`.
- **Heurística:** 8.
- **Solución:** separar en «Nueva factura» y «Ajustes del emisor»; mover métodos de pago a Pagos.
- **Esfuerzo:** L.

**F7 · Páginas muy largas sin encabezados ni acciones fijas**
- **Pantalla:** Editor (1877 px escritorio / 3713 móvil), Contratos (2024/3271), Mejoras (2175).
- **Problema:** el usuario pierde el contexto y debe hacer scroll doble para guardar o cambiar filtros.
- **Evidencia:** `capturas/admin-desktop-contracts.png`, `capturas/admin-desktop-improvements.png`.
- **Heurística:** 7, 8.
- **Solución:** sub-pestañas o acordeones por bloque, y barra de acciones sticky para Guardar.
- **Esfuerzo:** M.

**F8 · Búsquedas y filtros sin etiqueta**
- **Pantalla:** Historial (`history-search`, `history-status-filter`), Clientes (`client-catalog-search`), Mejoras (`improvements-search`), Cobros (`platform-token-company`).
- **Problema:** controles sin nombre accesible.
- **Evidencia:** `capturas/admin-desktop-history.png`, `capturas/admin-desktop-billing.png`.
- **Heurística:** 4.
- **Solución:** `aria-label` o etiqueta visible.
- **Esfuerzo:** S.

**F9 · Exportaciones ambiguas y repetidas**
- **Pantalla:** Inicio, Editor, Historial, Reportes, Por cobrar, Contratos.
- **Problema:** botones «CSV», «PDF», «CSV completo», «PDF completo», «PDF mensual» sin indicar qué exportan ni si respetan los filtros.
- **Evidencia:** `capturas/admin-desktop-history.png`, `capturas/admin-desktop-reports.png`.
- **Heurística:** 4.
- **Solución:** unificar a «Exportar CSV / PDF» con tooltip que indique el alcance (filtrado o completo).
- **Esfuerzo:** S.

**F10 · Acciones importantes dentro de `<details>` cerrados**
- **Pantalla:** Cobros de clientes.
- **Problema:** «Crear empresa» está escondido en un acordeón cerrado; se necesita un clic extra y no se descubre.
- **Evidencia:** `capturas/admin-desktop-billing.png`.
- **Heurística:** 6.
- **Solución:** dejar el formulario visible o destacar el acordeón.
- **Esfuerzo:** S.

**F11 · Tablas sin orden ni paginación**
- **Pantalla:** Contratos, Cobros, Mejoras.
- **Problema:** solo algunas tablas tienen búsqueda; ninguna tiene orden por columna ni paginación cuando crecen.
- **Evidencia:** `capturas/admin-desktop-contracts.png`.
- **Heurística:** 7.
- **Solución:** orden por columna y paginación reutilizable.
- **Esfuerzo:** M.

**F12 · Objetivos táctiles pequeños en móvil**
- **Pantalla:** Móvil · varias.
- **Problema:** entre 2 y 5 controles por pantalla miden menos de 32 px.
- **Evidencia:** `capturas/admin-mobile-contracts.png`.
- **Heurística:** 4.
- **Solución:** mínimo 40–44 px en botones de tabla y chips.
- **Esfuerzo:** S.

**F13 · Jerarquía débil en la vista previa de la factura**
- **Pantalla:** Editor · vista previa.
- **Problema:** pie legal a 11 px con contraste 2.56; el número de factura y los totales compiten con el resto.
- **Evidencia:** `capturas/task-print-editor.png`.
- **Heurística:** 8.
- **Solución:** reforzar el bloque de totales y subir el contraste del pie.
- **Esfuerzo:** S.

### P3 · Bajo

**F14 · Nombres inconsistentes**
- «Pagos» vs «Métodos de pago», «Historial y Facturas» vs «Historial», «Cobros de clientes» vs «Pagos de clientes». Evidencia: `capturas/admin-desktop-home.png`. Heurística 4. Esfuerzo S.

**F15 · El menú móvil no se cierra con Escape**
- Solo con el fondo o al cambiar de módulo. Heurística 3. Esfuerzo S.

**F16 · Sin enlace «saltar al contenido»**
- Con teclado hay que recorrer toda la navegación antes del contenido. La prueba mostró foco visible (outline verde de 3 px) en todos los botones. Heurística 1. Esfuerzo S.

**F17 · ID de empresa sin botón de copiar**
- En Equipo se muestra el ID pero no se puede copiar fácilmente. Evidencia: `capturas/admin-desktop-team.png`. Heurística 6. Esfuerzo S.

**F18 · Estados de carga poco claros**
- Algunas vistas aparecen vacías mientras llegan los datos; no hay spinner/skeleton consistente. Heurística 1. Esfuerzo S.

**F19 · El portal de suscripción guarda pagos en el navegador (localStorage)**
- Los pagos registrados en Planes no llegan al servidor ni al centro de cobros; se pierden al limpiar el navegador. Evidencia: `capturas/task-plans-payment.png`. Heurística 2. Esfuerzo M.

**F20 · «Cobros de clientes» desaparece para quien no es administrador de plataforma**
- No hay explicación ni estado bloqueado; el módulo simplemente no existe. Heurística 1. Esfuerzo S.

---

## 5. Tareas ejecutadas con Playwright

| Tarea | Resultado | Nota |
|---|---|---|
| Crear cliente | ✅ | «Cliente guardado correctamente» |
| Buscar cliente / estado vacío | ✅ | Filtra y muestra 0 filas sin resultados |
| Guardar factura vacía | ⚠️ | **Se guarda** (F1) |
| Guardar factura con datos | ⚠️ | El test no encontró el selector de líneas editable; se verificó la vista previa y el guardado |
| Historial: búsqueda | ✅ | Filtra correctamente |
| Historial: descarga CSV | ✅ | `facturapro-historial-completo.csv` |
| Crear contrato | ✅ | «Contrato guardado correctamente» |
| Invitar usuario por correo | ✅ | «Invitación enviada» |
| Editar método de pago y persistir | ✅ | Se conserva al cambiar de módulo |
| Cobros: seleccionar empresa | ✅ | Muestra ID, servicios, pagos, contratos y facturas |
| Cobros: generar token | ✅ | Token mostrado una sola vez |
| Cobros: crear empresa | ✅ | Invitación enviada (requiere abrir el acordeón, F10) |
| Planes: registrar pago | ✅ | Queda en el historial local (F19) |
| Mejoras: búsqueda | ✅ | Filtra de 12 a 6 |
| Vista de impresión | ✅ | Sin desbordes horizontales |
| Permisos de miembro | ⚠️ | Puede editar pagos y contratos (F4) |

**Errores de consola:** ninguno durante el recorrido. **Desbordes horizontales:** ninguno. **IDs duplicados:** ninguno.

---

## 6. Lo que no pude probar

- Diálogo real de impresión/descarga PDF (en headless no hay diálogo): se evaluó con `emulateMedia('print')` y capturas.
- Envío real de correos: Resend está simulado; no se envió ningún correo.
- Supabase de producción: se usó el entorno de prueba por indicación expresa.
- Navegadores Safari/Firefox y dispositivos físicos (iOS/Android): solo Chromium con viewports 1440×900, 768×1024 y 390×844.
- Lectores de pantalla (NVDA/VoiceOver): se revisó accesibilidad básica de etiquetas y contraste, no la experiencia con lector.
- Rendimiento, carga con miles de registros y migraciones de datos.
- Módulos que dependen de datos reales (cobros por contrato, cron de facturación).

---

## 7. Siguiente paso

No modifiqué código de la aplicación. Quedo a la espera de tu aprobación para la fase 2: dime qué hallazgos priorizar (recomiendo F1, F2, F3, F4 y F5) y en qué orden, y trabajaré en una rama nueva de git, módulo por módulo y con pruebas de ambos roles.

---

## 8. Fase 2 · Mejoras aplicadas (rama `ux/auditoria-fase2`)

Autorizadas y aplicadas en orden F1 → F5, con pruebas en ambos roles.

| ID | Problema | Solución aplicada | Commit | Antes | Después |
|---|---|---|---|---|---|
| F1 | Factura vacía se guardaba | Validación de cliente, al menos una línea y cantidad > 0 en cliente y servidor | `fb04969` | Badge 0 → 1 al guardar vacía | Bloqueada con mensaje; badge 0 → 0 |
| F2 | 17 campos sin etiqueta | `label[for]` y `aria-label` en campos estáticos y dinámicos | `a47f2e1` | 17 sin etiqueta | 0 sin etiqueta |
| F3 | Contraste insuficiente | Botones verdes a emerald-700, etiquetas del sidebar más claras, mapeo del tema oscuro para indigo/sky, pie de factura y botón «Exento todos» | `0663096` | 255 avisos de contraste | 0 en 30 pantallas |
| F4 | Miembro podía editar pagos | UI de solo lectura + aviso y validación de rol en el servidor (403) | `b9ddc5f` | PUT del miembro = 200 | PUT del miembro = 403 |
| F5 | Sin contexto del módulo en móvil | Título del módulo activo en el encabezado móvil | `820be5e` | Sin indicador | «Contratos», «Planes», etc. |

**Política de permisos aplicada (F4):** los datos de pago/emisor son administrativos (owner/admin); crear contratos sigue disponible para los miembros porque es operación diaria. Equipo y Cobros siguen reservados a admin/plataforma.

**Capturas después:** `auditoria/capturas-fase2/` (antes en `auditoria/capturas/`).

**Pruebas:** 27/27 en la rama. Cada módulo se probó con los roles admin y member.

**Pendiente:** F6–F20 (prioridad media y baja) quedan para una siguiente fase.
