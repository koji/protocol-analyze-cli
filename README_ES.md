# Protocol Analyze CLI

[English](README.md) | [日本語](README_JA.md) | [简体中文](README_ZH.md) | Español

Un CLI en TypeScript que analiza protocolos de Opentrons en Python y JSON con analizadores de Flex y OT-2 de versiones fijas.

## Demo

https://github.com/user-attachments/assets/c61005bd-f604-4d5e-95df-d3a25e1039fb

## Versiones actuales de los analizadores

| Paquete del CLI | Analizador de Flex | Analizador de OT-2 | Python |
|---|---|---|---|
| `protocol-analyze-cli@0.0.6` | `opentrons==10.2.0` | `opentrons==9.0.0` | 3.12 |

- El entorno de Python se crea con `uv` en el primer uso y se guarda en el directorio de caché del sistema operativo
- Después de la primera configuración, funciona sin conexión

## Requisitos

- Node.js 22.12 o posterior
- `uv` en el `PATH`, o su ejecutable indicado con `PROTOCOL_ANALYZE_UV_PATH`

## Instalación

```bash
npm install -g protocol-analyze-cli
```

Instala los comandos `protocol-analyze` y `paz`.

## Uso

`paz` es un alias corto de `protocol-analyze`; todos los ejemplos siguientes funcionan con cualquiera de los dos comandos.

```bash
# Analiza un protocolo y escribe el JSON de análisis en stdout
protocol-analyze analyze protocol.py --robot-type flex --json-output -

# Si se omite --robot-type en una terminal, se elige ot2 o flex de forma interactiva
protocol-analyze analyze protocol.py --json-output -

# Escribe la salida en un archivo / valida con --check
protocol-analyze analyze protocol.py --robot-type ot2 --json-output result.json
protocol-analyze analyze protocol.py --robot-type ot2 --check

# Si se omite el valor de salida, se escribe junto al archivo de entrada: protocol.analysis.json
protocol-analyze analyze protocol.py --robot-type flex --json-output

# Los paquetes zip y otras entradas también usan el analizador seleccionado
protocol-analyze analyze bundle.zip --robot-type flex --json-output -

# Usa un entorno de Python existente
protocol-analyze analyze protocol.py --robot-type flex --flex-python /path/to/python --json-output -
```

### Subcomandos

```bash
protocol-analyze env setup            # Preconstruye los entornos de flex y ot2
protocol-analyze env status           # Muestra el estado de la caché y los resultados de python -c
protocol-analyze env clean --yes      # Elimina toda la caché de los analizadores
protocol-analyze env clean --profile ot2 --yes
```

### Opciones principales

| Opción | Descripción |
|---|---|
| `--json-output [path \| -]` | JSON de análisis legible por máquina. Sin valor, escribe `<input>.analysis.json` junto a la entrada (`-` para stdout) |
| `--check` | Valida el resultado del análisis |
| `--rtp-values <path>` / `--rtp-files <path>` | Se reenvían al CLI de Python |
| `--log-output <path>` / `--log-level <level>` | Se reenvían al CLI de Python |
| `--leaks` / `--leaks-debug` | Se reenvían al CLI de Python |
| `--robot-type ot2\|flex` | Perfil del analizador. Se pregunta en una terminal si se omite; es obligatorio en shells no interactivos |
| `--flex-python <path>` / `--ot2-python <path>` | Usa el ejecutable de Python especificado |
| `--overwrite` | Sobrescribe los archivos de salida existentes sin preguntar |
| `--verbose` | Escribe diagnósticos del envoltorio en stderr |

### Runtime parameters

`--rtp-values <path>` y `--rtp-files <path>` se aceptan en ambos perfiles y se pasan sin cambios a `opentrons.cli analyze`. El envoltorio no analiza ni valida estos archivos; su formato y su comportamiento ante errores dependen de la versión de `opentrons` seleccionada. Las rutas relativas se resuelven desde el directorio de trabajo actual.

```bash
protocol-analyze analyze protocol.py --robot-type flex --rtp-values values.json --json-output -
```

Los nombres de salida predeterminados solo se pueden derivar cuando la entrada es un único archivo. Si un archivo de salida ya existe, el CLI pregunta antes de sobrescribirlo en una terminal; en un shell no interactivo, pasa `--overwrite` o elige otra ruta.

Los errores propios del envoltorio (`uv` no encontrado, fallo al construir el entorno, `--robot-type` omitido en un shell no interactivo, etc.) terminan con el código `2`. El código de salida del analizador se devuelve tal cual.

## Desarrollo

Para ejecutar desde el código fuente, instala las dependencias y compila:

```bash
pnpm install
pnpm build
```

La compilación genera `dist/cli.js` a partir de `src/` y proporciona los comandos `protocol-analyze` y `paz`.

Antes de un cambio, ejecuta las comprobaciones:

```bash
pnpm typecheck   # Comprobación de tipos
pnpm test        # Ejecuta las pruebas
pnpm lint        # Lint con oxlint
pnpm fmt:check   # Comprueba el formato con oxfmt
```

La publicación de una versión se describe en [docs/publishing.md](docs/publishing.md).
