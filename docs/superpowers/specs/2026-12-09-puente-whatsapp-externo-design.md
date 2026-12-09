# Puente externo de WhatsApp por bot

## Objetivo

Un bot puede dejar de contestar con OpenAI y actuar como puente. Con el switch encendido, un mensaje de texto de WhatsApp Cloud API se reenvía a una URL (n8n). n8n pide a esta app que muestre «escribiendo» y que envíe la respuesta. Esta app no guarda el mensaje, la respuesta ni el historial.

## Decisiones

- El corte ocurre en `handleMetaWebhook`, antes de `processMessage`. OpenAI, debounce y sesiones no ven ese mensaje.
- El destino es una URL `https` por bot. Apagar el switch conserva la URL y deja de usarla.
- Un solo `BRIDGE_API_TOKEN` en el entorno autentica las llamadas de n8n. No hay token por bot. El token de admin no sirve en esas rutas.
- El token de Meta sigue cifrado en el bot y no sale en las respuestas ni hacia n8n.
- UltraMsg y el webhook propio no usan este camino.
- Solo se reenvía texto. Imagen, audio y documento se reconocen y se ignoran.
- n8n responde enseguida a la aceptación del webhook. Esta app no espera a que terminen los agentes ni lee un `reply`.

## Datos

En el documento del cliente:

| Campo | Regla |
| --- | --- |
| `externalBridge` | Booleano. Ausente o distinto de `true` significa apagado. |
| `externalWebhookUrl` | String. Vacío si nunca se configuró. No es un secreto: `sanitizeClient` lo devuelve al panel. |

`BRIDGE_API_TOKEN` va en el entorno (EasyPanel y `docker-compose.yml`). No se guarda en Firestore ni se muestra en el panel.

## Panel

Pestaña Bot, debajo de «Estado del bot», en `public/js/app.js`:

- Switch **Respuesta externa**, mapeado a `externalBridge`.
- Con el switch encendido, campo **URL del webhook**. Obligatorio, solo `https`.
- Con el switch apagado, el campo se oculta. El formulario no envía `externalWebhookUrl`, así el `PUT` no la borra.
- Se guarda con **Guardar bot**, que ya exige edit-lock.

`POST /clients` y `PUT /clients/:clientId` validan antes de escribir:

- `externalBridge: true` con URL ausente, vacía o que no sea `https` → `400`.
- `externalBridge: false` guarda el booleano y no exige URL.
- Si el `PUT` no trae `externalWebhookUrl`, el valor anterior permanece.

## Mensaje entrante

`POST /api/webhooks/meta` verifica la firma como hoy. `handleMetaWebhook` resuelve el bot por `phone_number_id`.

| Situación | Efecto |
| --- | --- |
| Bot sin `externalBridge: true` | Sigue hacia `processMessage`. |
| Bot no identificado | Sigue el camino actual. No se reenvía. |
| Externo e inactivo (`botStatus === 'inactive'`) | `200`. No reenvía. No llama a OpenAI. Dedup queda cerrado. |
| Externo sin URL `https` | `200`. Se registra el error. No reenvía. No llama a OpenAI. Dedup queda cerrado. |
| Externo y el mensaje no es texto | `200`. No reenvía. No llama a OpenAI. Dedup queda cerrado. |
| Externo y texto | «Escribiendo», luego `POST` a la URL. |

El cuerpo del `POST` a n8n es exactamente:

```json
{
  "messageId": "wamid.HBg…",
  "from": "5216181556489",
  "phoneNumberId": "1014648871730756",
  "text": "hola",
  "pushName": "Javier Reyes",
  "timestamp": "1733760000"
}
```

- `from` es el `from` de Meta, sin recortar el `521`.
- `pushName` es `contacts[0].profile.name`. Si no viene, string vacío.
- `timestamp` es el del mensaje. Si no viene, string vacío.
- No se envían tokens, historial ni datos del bot.

`extractMetaInboundMessages` debe exponer `pushName` y `timestamp` para armar ese cuerpo.

Cada mensaje de texto del payload se reenvía en su propio `POST`. El `POST` a n8n tiene tope de 8 segundos y solo espera un 2xx. Si n8n no acepta o se vence el tiempo, se apaga el «escribiendo» de ese mensaje, se suelta el claim de `meta:{messageId}` y esta app responde `500` para que Meta pueda reintentar. Si n8n acepta, el dedup queda cerrado.

«Escribiendo» usa el mismo payload que `MetaWhatsappManager.showTyping`. Empieza al tener un texto válido, se renueva cada 20 segundos y se apaga a los 90 segundos o cuando `/api/whatsapp/send` envía por ese `phoneNumberId`. Si el indicador falla, se registra y el reenvío sigue.

## Salida

Rutas nuevas, después de `express.json()`, sin `requireAdminAuth`. Middleware propio que compara `Authorization: Bearer` con `BRIDGE_API_TOKEN` usando comparación de tiempo constante.

| Condición | Respuesta |
| --- | --- |
| `BRIDGE_API_TOKEN` ausente | `503` |
| Bearer ausente o distinto | `401` |
| Body incompleto | `400` |
| `phoneNumberId` sin bot, sin Meta, o con el switch apagado | `404` |
| Meta rechaza la llamada | `502`, sin el token en el cuerpo |

`POST /api/whatsapp/typing`

```json
{ "phoneNumberId": "1014648871730756", "messageId": "wamid.HBg…" }
```

Llama a `showTyping` con el token de Meta del bot.

`POST /api/whatsapp/send`

```json
{ "phoneNumberId": "1014648871730756", "to": "5216181556489", "text": "el mensaje" }
```

`text` vacío o solo espacios: `200` y `{ "ok": true, "sent": false }`, sin llamar a Meta. Con texto, `sendMessage` y `200` con `{ "ok": true, "sent": true }`. En ambos casos se apaga el renovador de «escribiendo» de ese `phoneNumberId`.

`to` se manda tal cual, solo dígitos, sin convertir `521` a `52`.

## Errores que no cambian

- Firma de Meta inválida: `401`, sin reenvío.
- Webhook sin mensajes entrantes (entregado, leído): `200`, sin reenvío.

## Tests

Jest, junto a `tests/http/meta-webhook.test.js` y `tests/unit/metaWebhook.test.js`:

- Bot externo con texto: hace `POST` al webhook y no llama a `processMessage`.
- Bot sin switch: sigue a `processMessage` y no hace `POST` externo.
- Externo inactivo, URL inválida y mensaje no texto: no reenvía y no llama a OpenAI.
- n8n no acepta: se suelta el dedup.
- n8n acepta: un segundo webhook con el mismo `messageId` no reenvía.
- `typing` y `send`: `503` sin token de entorno, `401` con token ajeno, `400` con body incompleto, `404` si el bot no es externo, `200` y `sent: false` con texto vacío.
- `PUT /clients/:clientId`: `400` si el switch está encendido sin URL `https`. Apagado, no borra la URL si el body no la trae.

## Fuera de alcance

- Guardar mensajes, respuestas de n8n o sesiones del puente.
- Token de puente por bot.
- Reenviar imagen, audio o documento.
- Esperar un `reply` de n8n en la misma llamada.
- Aplicar el switch a UltraMsg o al webhook propio.
- Cambiar el flujo de los bots que siguen con OpenAI.
