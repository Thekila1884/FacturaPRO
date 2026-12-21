# FacturaPro Desktop (Electron)

Etapa 1: app de escritorio que ejecuta FacturaPro localmente. Requiere conexión a internet para autenticación y datos (Supabase).

## Requisitos
- Node.js 22+
- `facturacionLocal/.env` con `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` y `SUPABASE_ANON_KEY`.

## Uso
```bash
cd facturacionLocal
npm run build          # genera tailwind.css
cd desktop
npm install
npm start              # abre la app de escritorio
```

Empaquetado:
```bash
npm run dist           # genera el instalador en desktop/dist
```

## Siguientes etapas
2. Base de datos local (SQLite) para trabajar sin conexión.
3. Sincronización con Supabase y cola de cambios offline.
