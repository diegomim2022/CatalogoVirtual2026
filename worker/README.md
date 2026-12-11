# Worker de Voz Universal (STT + TTS Neuronal) — Más Accesorios

Permite que el micrófono (`🎤`) y la voz fluida de Sofía funcionen en **todos los navegadores** (Chrome, Edge, Safari, Brave, Opera, Firefox y celulares) sin exponer API keys en el catálogo.

## Qué incluye
- **`POST /stt`**: Transcribe voz grabada con `MediaRecorder` usando **Groq Whisper (`whisper-large-v3-turbo`)** — capa gratuita muy generosa y ~0.4 s de respuesta en español.
- **`POST /tts`**: Sintetiza voz femenina fluida neuronal en MP3 usando el primer proveedor que configures:
  1. **Azure Speech (Recomendado, 500.000 caracteres/mes GRATIS):** voz colombiana `es-CO-SalomeNeural`.
  2. **ElevenLabs:** voz ultra-realista (`ELEVENLABS_API_KEY`).
  3. **OpenAI TTS:** voz `nova` (`OPENAI_API_KEY`).

## Despliegue en 3 minutos (Windows PowerShell)

1. Crea una cuenta gratuita en [Cloudflare](https://dash.cloudflare.com/) y en [Groq Console](https://console.groq.com/keys) (genera una API key gratis).
2. (Opcional para voz neuronal colombiana gratis) Crea un recurso **Speech** nivel **Free F0** en Azure y copia tu `Key` y `Region` (ej. `eastus`).
3. En PowerShell dentro de `d:\AppCatalago\worker`:

```powershell
cd d:\AppCatalago\worker
npx wrangler login
npx wrangler secret put GROQ_API_KEY
# Opcional para voz neuronal fluida (elige UNO):
npx wrangler secret put AZURE_SPEECH_KEY
npx wrangler secret put AZURE_SPEECH_REGION
# (o bien ELEVENLABS_API_KEY / OPENAI_API_KEY)
npx wrangler deploy
```

4. Copia la URL que devuelve Cloudflare (ej. `https://mas-accesorios-voz.<tu-subdominio>.workers.dev`) y pégala en `js/config.js`:

```js
voiceApiUrl: 'https://mas-accesorios-voz.<tu-subdominio>.workers.dev'
```

5. Sube el cambio a GitHub (`git push`) y listo: el catálogo cambiará automáticamente a micrófono universal + voz neuronal fluida en todos los navegadores.
