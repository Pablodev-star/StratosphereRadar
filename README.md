# Stratosphere Radar

Radar de vuelos en 3D y en tiempo real sobre una Tierra a escala 1:1. Sin anuncios, sin cuentas y sin proveedores de globo: el motor, el terreno, la atmósfera, las nubes y los aeropuertos se generan en tu dispositivo a partir de datos abiertos.

- **Web / PWA**: se instala en la pantalla de inicio de móviles y tabletas (Android, iOS, iPadOS).
- **Escritorio**: Windows, macOS y Linux (Electron), con relay de datos integrado.

## Qué incluye

**Planeta y cielo**
- Globo propio en WebGL2 (three.js) con quadtree Web Mercator y LOD por error en pantalla.
- Imágenes Sentinel‑2 cloudless (EOX) y relieve AWS Terrain Tiles (Terrarium).
- Profundidad invertida (reversed‑Z) y render relativo a la cámara: precisión de milímetros a escala planetaria.
- Atmósfera física (Rayleigh, Mie y ozono) con LUTs de transmitancia y dispersión múltiple.
- Sol a escala real que ilumina el planeta. La Tierra rota en tiempo real y su órbita sigue las estaciones con efemérides reales.
- Luna con fase real y luz lunar calibrada.
- Crepúsculo civil, náutico y astronómico con la iluminancia medida.
- Estrellas Hipparcos colocadas en su posición real para la fecha y la Vía Láctea en HDR.
- Pipeline HDR: bloom físico, exposición automática y tone mapping ACES.

**Meteorología real, volumétrica**
- Nubes volumétricas por ray marching con ruido Perlin‑Worley 3D generado en GPU, reproyección temporal y LOD por tamaño de píxel.
- Las nubes salen del modelo **NOAA GFS** (0,25°/0,5°/1°, descargado por rangos de bytes del bucket público de AWS y decodificado GRIB2 en un worker): nubosidad por niveles de presión, bases, convección, CAPE, reflectividad, precipitación, viento, visibilidad y temperatura.
- Las nubes avanzan con el viento real y el modelo se actualiza con cada nuevo ciclo. Las capas de los METAR cercanos (FEW/SCT/BKN/OVC a su altura) se mezclan cerca de cada aeropuerto. Puedes entrar en las nubes con la cámara.
- Lluvia y nieve volumétricas bajo las nubes que precipitan.
- Cumulonimbos con yunque, rayos con descargas de retorno donde hay convección real y ciclones del NHC.
- Auroras 3D desde el modelo OVATION y el índice Kp de NOAA SWPC, en coordenadas geomagnéticas, con la altura y los colores (verde, rojo y azul) de cada emisión.
- Capas de temperatura, precipitación y partículas de viento en tiempo real, con leyenda.

**Ciudades y luces nocturnas desde OpenStreetMap** (teselas vectoriales de OpenFreeMap)
- Edificios 3D con alturas y colores de OSM, con ventanas encendidas de noche.
- Carreteras sobre el relieve con marcas viales y farolas reales.
- Árboles en bosques y parques que cambian con la estación.
- Coches que circulan por la red viaria por su carril, con faros, luces de freno e intermitentes. El sentido de circulación (derecha o izquierda) depende del país.
- Luces nocturnas en todo el planeta dibujadas con la forma real de calles, edificios, poblaciones y plataformas de aeropuerto. La contaminación lumínica ilumina la base de las nubes.

**Aeropuertos**
- Base de datos de OurAirports: ICAO/IATA, pistas, frecuencias, navaids y países.
- Escena 3D construida desde OSM (Overpass, o teselas vectoriales como respaldo):
  - pistas con numeración en tipografía de pista, umbrales, zona de toma de contacto y puntos de visada;
  - rodaduras con eje amarillo, barras de parada y letreros;
  - terminales de cristal con luz interior azulada, hangares, torre de control con interior iluminado, mangas que se acoplan a los aviones y torres de iluminación.
- Luces reales: ALS, bordes, eje, TDZ, rodaduras y barras de parada, con halo en la niebla según la visibilidad real.
- **PAPI funcional**: responde a la trayectoria real del avión en aproximación, teniendo en cuenta la antigüedad del dato y el error máximo.
- Ficha del aeropuerto:
  - METAR y TAF reales (copiables) con interpretación;
  - frecuencias con cuántos y qué aviones hay en cada una;
  - aviones en tierra, rodando, despegando, aterrizando y en aproximación;
  - cartas oficiales (enlaces del AIP de cada país) y diagrama generado;
  - fotos.

**Tráfico aéreo**
- ADS‑B en directo (adsb.lol, adsb.fi, airplanes.live y OpenSky como respaldo); la frecuencia de consulta se adapta a los límites de cada proveedor.
- Estima la posición a 60 fps entre actualizaciones (rumbo, velocidad vertical, aceleración e inercia).
- Iconos 2D de lejos y modelos 3D de cerca, con luces de navegación, estrobos, beacon y luces de aterrizaje.
- Jet blast por tipo de avión: un B747 no es un C172.
- Vistas de seguimiento, exterior, cabina y ala, además de la vista desde la torre con su interior simulado. En la torre, el radar de la consola muestra el tráfico real.

## Uso

```bash
npm install
npm run dev        # http://localhost:5173 (incluye el relay de datos)
npm run build      # genera dist/
npm run preview    # sirve dist/ con el relay
```

Enlaces directos: `?ap=LEMD`, `?lat=40.41&lon=-3.70&range=3000&tilt=70&heading=30`. Para simular una fecha concreta: `&t=2026-12-20T07:50:00Z`.

### Escritorio

```bash
npm run desktop                       # compila la web y abre la app de escritorio
cd desktop && npm run dist            # instaladores (.exe/.dmg/.AppImage/.deb)
```

El workflow `desktop.yml` genera los instaladores de las tres plataformas al publicar una etiqueta `v*`.

### GitHub Pages y el relay de datos

`pages.yml` publica `dist/` en GitHub Pages en cada push a `main`. Las fuentes ADS-B abiertas (adsb.lol, adsb.fi) no envían cabeceras CORS, así que un navegador no puede llamarlas directamente: **la web publicada necesita un relay de datos para mostrar aviones**. La app de escritorio y `npm run dev`/`preview` ya llevan uno integrado.

Relay automático (recomendado, una sola vez, gratis):

1. Crea una cuenta en Cloudflare y abre **Workers & Pages** una vez (así se crea tu subdominio `*.workers.dev`).
2. Crea un API token con la plantilla **Edit Cloudflare Workers** y copia tu **Account ID**.
3. En GitHub: **Settings → Secrets and variables → Actions** añade los secretos `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID`.
4. Relanza el workflow **Deploy web app to GitHub Pages** (pestaña Actions → Run workflow). Despliega `relay/cloudflare-worker.js` y deja su URL integrada en la web.

Alternativas: define la variable de repositorio `RELAY_URL` con la URL de un relay ya desplegado, o pégala en **Ajustes → Relay de datos** dentro de la app (solo para ese navegador).

Sin relay, la web intenta OpenSky directamente (créditos diarios limitados) y avisa en la barra de estado. El relay solo reenvía peticiones a una lista cerrada de servidores.

## Fuentes de datos y atribuciones

| Datos | Proveedor |
|---|---|
| Imágenes satélite | Sentinel‑2 cloudless — https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data) |
| Relieve | AWS Terrain Tiles (Mapzen/Tilezen, SRTM, GMTED, ETOPO1…) |
| Mapas vectoriales | © OpenStreetMap contributors, teselas de OpenFreeMap (esquema OpenMapTiles) |
| Aeropuertos | OurAirports (dominio público), OpenStreetMap vía Overpass |
| ADS‑B | adsb.lol (ODbL), adsb.fi, airplanes.live, The OpenSky Network |
| Meteorología | NOAA GFS (NOMADS/AWS Open Data), METAR/TAF de aviationweather.gov |
| Clima espacial | NOAA SWPC (OVATION, Kp) |
| Ciclones | NOAA NHC |
| Estrellas | Catálogo Hipparcos (ESA) |
| Fotos de aviones | planespotters.net |

## Estructura

```
src/core      motor, cámara, reloj, efemérides, geodesia, red
src/globe     globo quadtree, workers de teselas, material del terreno
src/render    pipeline HDR, atmósfera, materiales, campos de luces
src/sky       estrellas y Vía Láctea
src/weather   GFS/GRIB2, nubes volumétricas, lluvia, rayos, auroras, capas
src/city      ciudad OSM: edificios, carreteras, farolas, árboles, coches, luces nocturnas
src/airports  base de datos, escena 3D, PAPI, torre, mangas
src/traffic   ADS-B, estima, modelos, luces, jet blast
src/ui        interfaz (escritorio y móvil)
relay/        relay de datos (Node y Cloudflare Worker)
desktop/      app de escritorio (Electron)
```

Licencia MIT.
