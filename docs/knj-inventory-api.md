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
- La empresa es fija por configuración: la clave solo puede leer el
  inventario `available` de esa empresa, nunca otra.
- `q` busca por nombre o SKU. Máximo 50 filas (`limit` opcional, 1–50).
- Sin configuración completa responde `503`; clave ausente o mala, `401`.
  En ningún error devuelve datos.

## Qué cargar

### 1. Vercel (proyecto del CRM Zarko) — variables de entorno

| Variable | Valor |
| --- | --- |
| `KNJ_INVENTORY_API_KEY` | Una clave larga generada por el dueño (mínimo 16 caracteres; recomendado 32+ aleatorios). Se carga solo en Vercel y en el panel de KNJ, nunca por chat. |
| `KNJ_INVENTORY_COMPANY_ID` | El `id` de la empresa Zarko en la tabla `companies` del CRM. |
| `KNJ_INVENTORY_PUBLIC_ORIGIN` | Opcional. Origen para imágenes relativas; por defecto `https://www.grupozarko.com.br`. |

Después de cargarlas, redesplegar el CRM en Vercel para que tomen efecto.

### 2. KNJ BOT CLOUD — Fuentes de datos

Empresa Zarko → nueva conexión **API REST**:

- URL base: `https://www.grupozarko.com.br`
- Ruta: `/api/knj/inventory?q={q}`
- Autenticación: header `X-Api-Key` con la misma clave cargada en Vercel.
- Mapeo: `producto`, `sku`, `precio`, `stock`, `moneda`, `imagen`
  (ya coinciden con los nombres por defecto).
- Probar conexión (vista previa), asignar el bot **Mathias** y guardar.

### 3. Prueba viva

Preguntarle a Mathias por un producto con stock conocido y por uno
inexistente: debe responder precio/stock reales y no inventar el segundo.
Si el inventario de la empresa está vacío, la IA dirá que lo verifica
con el equipo.
