# FacturaPRO

Sistema local de facturación comercial con backend Node.js y base de datos PostgreSQL en Supabase.

## Presentación del sistema

La página principal (`/`) es una presentación pública de FacturaPro con una vista ilustrativa del panel y enlaces para conocer el sistema. [`que-es-facturapro.html`](./que-es-facturapro.html) describe sus módulos y alcance. La aplicación se conserva en `/sistema_de_facturaci_n_comercial_panam_usd_itbms.html`; esta ruta abre el acceso al sistema.

## Requisitos

- Node.js 22.13 o posterior.
- Un proyecto Supabase.

## Configuración de Supabase

1. En el SQL Editor de Supabase, ejecuta [`supabase/schema.sql`](./supabase/schema.sql).
2. Copia `.env.example` a `.env`.
3. Configura `SUPABASE_URL`, `SUPABASE_ANON_KEY` (clave publicable/anon) y `SUPABASE_SERVICE_ROLE_KEY` (clave secreta de servidor, en **Project Settings → API Keys**). La clave de servicio nunca sale del backend; las operaciones de cada usuario usan su sesión y RLS.
4. No compartas la clave `service_role` ni la guardes en el frontend. `.env` está excluido de Git; mantenlo privado.
5. `FACTURAPRO_ALLOWED_EMAILS` identifica la cuenta propietaria y por defecto contiene `Emanuel.cedeno@vendedores.site`. El propietario puede invitar colaboradores; solo usuarios con membresía activa en la empresa pueden iniciar sesión.
6. Antes de crear la primera cuenta administradora, configura `FACTURAPRO_SETUP_TOKEN` en `.env` con un valor aleatorio privado de al menos 32 caracteres. No lo compartas ni lo guardes en el frontend o en Git. No es necesario si ya existe una cuenta.
7. Si ya tienes `data/facturapro.sqlite` con tu cuenta o datos SQLite, ejecuta `npm run migrate:sqlite`. El proceso importa el hash de contraseña, la configuración y facturas faltantes sin copiar la contraseña en texto plano ni reemplazar registros existentes.
8. Inicia el sistema con `npm start` y abre <http://127.0.0.1:3000>. El comando compila el CSS de Tailwind antes de iniciar el backend. No uses la vista previa de Live Server de VS Code (por ejemplo, el puerto 3317): sirve archivos estáticos y no incluye las rutas `/api`.

El servidor verifica la conexión y las tablas de Supabase antes de iniciar. Solo puede escuchar en `127.0.0.1`, `::1` o `localhost`; no lo expongas mediante un proxy o túnel si quieres mantenerlo solo para ti. Cuando aún no existe administrador, el token configurado se acepta durante 15 minutos en instalaciones locales y nunca se imprime en logs. Si falta, el servidor no inicia y solicita configurarlo en `.env`.

La autenticación se realiza con correo y contraseña de Supabase Auth. El backend verifica la sesión y la membresía de la empresa en cada solicitud y al cambiar de pestaña; si la cuenta no pertenece a una empresa, invalida la sesión. El propietario puede invitar colaboradores desde **Equipo**; cada invitación crea una membresía para esa empresa y los límites del plan se verifican en el servidor. Configura SMTP de Supabase Auth y `SUPABASE_AUTH_REDIRECT_URL` para entregar los enlaces de invitación.

Para instalaciones anteriores, conserva el registro de administrador y los datos de Supabase existentes y usa el flujo de migración que aparece al iniciar sesión. La configuración inicial y el aprovisionamiento de empresas quedan limitados a los correos de `FACTURAPRO_ALLOWED_EMAILS`; las invitaciones de colaboradores se envían desde el módulo **Equipo**.

El servidor local revisa los vencimientos al iniciar y cada día a medianoche de Panamá. Para despliegues en Vercel, configura `CRON_SECRET` con un valor privado aleatorio de al menos 32 caracteres. Para enviar los PDF por correo, configura `RESEND_API_KEY` y `RESEND_FROM_EMAIL` con una dirección remitente verificada en Resend. Mantén estos valores solo en el servidor.

### Respaldos cifrados en Cloudflare R2

El respaldo diario de Vercel exporta empresas, membresías, facturas, configuración y correlativos de facturas de contrato, los comprime con gzip y los cifra con AES-256-GCM antes de subirlos a `facturapro/backups/AAAA-MM-DD.fprb`. Los objetos con más de 30 días se eliminan. La tarea corre a las 06:00 UTC; usa el mismo `CRON_SECRET` que el cron de contratos.

Configura estas variables privadas en Vercel: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` y `BACKUP_ENCRYPTION_KEY`. Genera esta última con `openssl rand -base64 32` y almacénala separada del bucket: si se pierde, los respaldos no se pueden descifrar. Supabase Auth (usuarios y credenciales) no se incluye en el archivo; conserva también el mecanismo de respaldo de Supabase para poder recuperar las identidades. Antes de depender de este respaldo, prueba periódicamente el proceso de restauración en un proyecto Supabase aislado; el archivo contiene datos cifrados y debe descifrarse y reimportarse respetando las claves foráneas (empresas, membresías, configuración y facturas).

`decryptBackupDocument` en `backups.mjs` descifra y valida localmente el formato y las tablas requeridas; no ejecuta una restauración. Las pruebas de `npm test` comprueban integridad y formato. Realiza cualquier restauración manual en un proyecto Supabase aislado, nunca directamente sobre producción.

FacturaPRO no guarda fotos, evidencias ni PDFs generados: los PDF se crean al exportar o enviar una factura. Por eso actualmente no se necesita almacenamiento de archivos separado ni compresión de imágenes. No se archivan ni eliminan automáticamente datos de facturación.

La importación desde `localStorage` de la versión anterior sigue disponible al iniciar sesión. Ejecuta `npm test` para probar autenticación, facturas y persistencia usando un servicio Supabase simulado.

En **Configuración de pagos** puedes guardar instrucciones para cada método disponible (ACH, Yappy, efectivo, tarjetas y crédito). Se conservan en Supabase y el método seleccionado añade automáticamente sus instrucciones a la factura y al PDF. Los datos ACH guardados anteriormente se conservan.

Al iniciar sesión, el panel principal permite abrir **Facturación**, **Historial**, **Clientes**, **Reportes**, **Cuentas por cobrar**, **Configuración de pagos**, **Contratos y cobros recurrentes**, **Planes** y **Equipo** (para propietarios y administradores). También muestra los importes facturados, cobrados y pendientes, junto con un gráfico de barras de la facturación de los últimos seis meses; las facturas anuladas no se incluyen en los importes.

El módulo **Planes** presenta la comparación mensual de Básico ($25, 1–3 usuarios, Factura Pro o HSEQ, soporte por correo), Profesional ($50, 5–10 usuarios, ambos sistemas, soporte por WhatsApp y correo) y Empresarial ($100, usuarios ilimitados desde 20, ambos sistemas y mejoras priorizadas, soporte prioritario).

El módulo **Clientes** permite ver todos los datos de cada cliente y exportar el catálogo completo o un cliente individual. **Historial**, **Reportes** y **Cuentas por cobrar** permiten ver los detalles de las facturas y exportar sus datos, incluidos los renglones, totales, motivo de anulación, fecha de pago e historial de auditoría, en CSV o PDF. Los reportes filtran por fechas, estado, cliente y contrato, y muestran importes cobrados, pendientes y vencidos. Las cuentas por cobrar solo incluyen facturas pendientes. El panel principal, los datos del emisor y la configuración de pagos también se pueden exportar en CSV o PDF. Las descargas PDF abren el diálogo de impresión del navegador; selecciona **Guardar como PDF** para guardar el archivo. Las exportaciones CSV protegen los valores que podrían interpretarse como fórmulas.

**Cuentas por cobrar** agrupa facturas pendientes por vencimiento (al día, 1–30, 31–60 y más de 60 días); las que no tienen fecha de vencimiento se muestran aparte. El cron diario envía recordatorios a clientes con correo válido el día del vencimiento y 3 y 7 días después; no envía recordatorios para facturas pagadas o anuladas y registra el resultado para evitar duplicados. **Contratos y cobros recurrentes** permite registrar vigencia, intervalo de 1 a 30 días o un plan anual de 365 días, monto base por período y un título personalizado para las facturas del contrato; imprimir el contrato y activar los cobros por separado. Puedes elegir por contrato el método de pago que aparecerá en el PDF y el correo, y configurar sus instrucciones y datos transaccionales en **Configuración de pagos**. También puedes elegir si se generan facturas en la fecha de vencimiento, si se aplica ITBMS del 7% y si la factura PDF se envía al correo del cliente. También puedes generar y enviar manualmente la factura del próximo período activo; la identidad del contrato y vencimiento evita duplicados. Las facturas de contrato usan el correlativo atómico `C-FAC-0001` en adelante, seguido de las iniciales del cliente. El correlativo se conserva aunque se elimine una factura y los números heredados que empiezan en `0000` se normalizan al iniciar sesión. Aplica la versión actualizada de `supabase/schema.sql` antes de desplegar para crear la secuencia atómica. El módulo muestra el conteo de facturas por contrato y un historial filtrable con el estado del correo. Si falla un envío, el historial permite reintentarlo y muestra el motivo que devuelva el proveedor. Los cambios de estado, pagos y anulaciones registran actor, fecha y motivo; las anulaciones requieren motivo. Clientes, contratos, cobros y facturas se guardan en Supabase.

## Inicio automático en Linux

El servicio de usuario de systemd en `deploy/systemd/facturapro.service` inicia FacturaPro al comenzar tu sesión. Instálalo y actívalo con:

```sh
mkdir -p ~/.config/systemd/user
cp deploy/systemd/facturapro.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now facturapro.service
```

Consulta el estado con `systemctl --user status facturapro.service` y los registros con `journalctl --user -u facturapro.service`. El servicio carga las variables locales desde `.env`; el archivo no se copia ni se versiona.

## Desplegar en Vercel

1. En Vercel, importa `Thekila1884/FacturaPRO` desde GitHub y usa la rama `main`.
2. En **Settings → Environment Variables**, agrega `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `FACTURAPRO_ALLOWED_EMAILS` y `SUPABASE_AUTH_REDIRECT_URL` para Production (y Preview si lo necesitas). Mantén en `FACTURAPRO_ALLOWED_EMAILS` solo `Emanuel.cedeno@vendedores.site`. Para procesar contratos y respaldos, configura `CRON_SECRET` (mínimo 32 caracteres); para correos, agrega `RESEND_API_KEY`, `RESEND_FROM_EMAIL` y configura SMTP en Supabase Auth. Para respaldos, agrega además las cinco variables de R2 indicadas arriba. Nunca subas `.env` ni secretos a GitHub.
3. Ejecuta el contenido actualizado de [`supabase/schema.sql`](./supabase/schema.sql) en el SQL Editor de Supabase antes de desplegar; migra las tablas existentes, crea empresas/membresías y activa las políticas RLS.
4. Despliega. El comando `npm run build` compila Tailwind y prepara `public/` como carpeta de salida; `vercel.json` la declara, publica el HTML en `/` y reescribe `/api/*` a la función `api/index.mjs`.

Las sesiones, el bloqueo de intentos, el procesamiento diario de facturas y el respaldo cifrado funcionan en Vercel. El cron procesa vencimientos a las 00:00 de Panamá (05:00 UTC) y respalda a las 06:00 UTC. Si despliegas sin una cuenta existente, configura `FACTURAPRO_SETUP_TOKEN` como variable de entorno de Vercel (mínimo 32 caracteres) antes de crearla.
