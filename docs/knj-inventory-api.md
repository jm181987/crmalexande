# API de inventario para KNJ (solo lectura)

Endpoint para que KNJ BOT CLOUD (Fuentes de datos, fuente REST) lea
productos y stock de una empresa del CRM y la IA responda con datos
reales.

```
GET /api/knj/inventory?q={q}
Header: X-Api-Key: <clave>
→ { "data": [ { "producto", "sku", "precio", "stock", "moneda", "imagen" } ] }
```

- Sin sesión JWT: se protege solo con `X-Api-Key`.
- La empresa sale de la clave: cada clave pertenece a una empresa y solo
  puede leer el inventario `available` de esa empresa, nunca otra.
- `q` busca por nombre o SKU. Máximo 50 filas (`limit` opcional, 1–50).
- Clave ausente, mala o revocada: `401`. En ningún error devuelve datos.

## Qué cargar (sin variables de entorno ni SQL)

### 1. CRM Zarko — generar la clave

Entrar como administrador (owner/manager) de la empresa →
**Stock → Conexión KNJ → «Generar clave para KNJ»**.

- La clave se muestra **una sola vez**: copiarla en ese momento. En la
  base se guarda solo su hash (sha256), en la tabla
  `crm_knj_inventory_api_keys`, que el sistema crea solo al primer uso.
- **Regenerar** crea una clave nueva e invalida la anterior de inmediato.
- **Revocar** corta el acceso de KNJ hasta generar una clave nueva.
- El panel muestra si hay clave activa, cuándo se creó y su último uso.
  Un agente (rol `agent`) no ve la pestaña ni puede generar/revocar.

### 2. KNJ BOT CLOUD — Fuentes de datos

Empresa Zarko → nueva conexión **API REST**:

- URL base: `https://www.grupozarko.com.br`
- Ruta: `/api/knj/inventory?q={q}`
- Autenticación: header `X-Api-Key` con la clave generada en el paso 1.
- Mapeo: `producto`, `sku`, `precio`, `stock`, `moneda`, `imagen`
  (ya coinciden con los nombres por defecto).
- Probar conexión (vista previa), asignar el bot **Mathias** y guardar.

### 3. Prueba viva

Preguntarle a Mathias por un producto con stock conocido y por uno
inexistente: debe responder precio/stock reales y no inventar el segundo.
Si el inventario de la empresa está vacío, la IA dirá que lo verifica
con el equipo.

## Respaldo legacy (opcional)

Las variables de entorno del flujo anterior siguen funcionando como
respaldo si están cargadas en Vercel; no hacen falta si se usa la clave
del panel:

| Variable | Valor |
| --- | --- |
| `KNJ_INVENTORY_API_KEY` | Clave larga (mínimo 16 caracteres). |
| `KNJ_INVENTORY_COMPANY_ID` | El `id` de la empresa en la tabla `companies`. |
| `KNJ_INVENTORY_PUBLIC_ORIGIN` | Opcional. Origen para imágenes relativas; por defecto `https://www.grupozarko.com.br`. |

Una clave del panel revocada responde `401` aunque el respaldo env esté
cargado: revocar siempre corta esa clave.
