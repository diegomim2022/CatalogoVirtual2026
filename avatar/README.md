# Guía de Producción de Clips para el Avatar (Más Accesorios)

El widget del avatar (`js/avatar.js`) ya está funcionando en modo **vista previa animada** y preparado para cambiar automáticamente a **video con fondo transparente (estilo `waoo.pe`)** en cuanto agregues tus clips en `avatar/clips/` (o en un bucket CDN como Cloudflare R2) y actualices `avatar/manifest.json`.

---

## 1. Lista mínima de clips a generar (plano medio / tres cuartos, 9:16 o 704×1280, 25 fps)

| Clave en `manifest.json` | Duración sugerida | Qué debe hacer el personaje |
| :--- | :--- | :--- |
| `saludo` | 3–5 s | Saluda con la mano y sonríe (*"¡Hola! Soy Sofía, te ayudo a encontrar accesorios o precios mayoristas"*). |
| `reposo` (2 o 3 clips) | 4–6 s c/u | En silencio: respira suave, parpadea, ligero movimiento natural de cabeza/hombros. |
| `hablando` | 4–6 s (loop) | Gesticulación amable hablando (se usa como respaldo al mostrar resultados de búsqueda). |
| `mayorista` | 5–7 s | Explica pedido mínimo de \$200.000 COP y validación de mayoristas. |
| `ofertas` | 4–5 s | Presenta las promociones vigentes del catálogo. |
| `envios` | 4–6 s | Explica envíos nacionales y confirmación por WhatsApp. |
| `contacto` | 4–5 s | Invita a escribir directo al asesor por WhatsApp. |

---

## 2. Cómo generar el personaje (flujo rápido sin estudio)

1. **Imagen base del personaje:** Genera una foto vertical (plano tres cuartos, iluminación frontal limpia, **fondo verde chroma `#00FF00` uniforme**) con Midjourney, Flux o Nano Banana / Gemini.
2. **Audio de cada frase:** Graba una voz real o genera los audios en español Colombia con ElevenLabs / TTS.
3. **Animación con lip-sync:** Sube la imagen base + cada audio a **Hedra**, **Kling**, **Hailuo (MiniMax)** o **HeyGen** para exportar los `.mp4` con fondo verde.

---

## 3. Convertir fondo verde a video transparente con FFmpeg (Windows PowerShell)

### Para Chrome, Edge, Firefox y Android (`.webm` VP9 con canal alfa)
```powershell
ffmpeg -i saludo_chroma.mp4 `
  -vf "colorkey=0x00FF00:0.28:0.12,scale=540:-2:flags=lanczos" `
  -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 600k -auto-alt-ref 0 `
  -c:a libopus -b:a 64k `
  avatar/clips/saludo.alfa.webm
```

### Para iPhone / iPad / Safari (`.mov` HEVC con canal alfa)
> Nota: En Windows el encoder `hevc_videotoolbox` no existe (es de macOS). Si exportas desde Mac usa `hevc_videotoolbox -alpha_quality 0.75 -vtag hvc1`. En Windows puedes subir el `.webm` a **CloudConvert / Rotato Converter** para generar el `.mov` HEVC-alpha equivalente.

### Para los clips de reposo (sin pista de audio, más livianos)
```powershell
ffmpeg -i reposo1_chroma.mp4 `
  -vf "colorkey=0x00FF00:0.28:0.12,scale=540:-2:flags=lanczos" `
  -an -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 450k -auto-alt-ref 0 `
  avatar/clips/reposo_1.alfa.webm
```

---

## 4. Activar los clips sin tocar código

Edita [avatar/manifest.json](manifest.json):

```json
"media": {
  "baseUrl": "https://tu-cdn-r2.dev/avatar/",
  "poster": "reposo_1.png",
  "clips": {
    "saludo": { "webm": "saludo.alfa.webm", "mov": "saludo.alfa.mov", "loop": false },
    "reposo": [
      { "webm": "reposo_1.alfa.webm", "mov": "reposo_1.alfa.mov" },
      { "webm": "reposo_2.alfa.webm", "mov": "reposo_2.alfa.mov" }
    ],
    "hablando": { "webm": "hablando.alfa.webm", "mov": "hablando.alfa.mov", "loop": true }
  }
}
```

En cuanto `manifest.json` tenga rutas válidas en `clips`, el reproductor oculta el placeholder automáticamente y activa el fondo 100% transparente con *cross-fade* entre clips.
