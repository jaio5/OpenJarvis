<#
  Instalador de Artemisa (fork jaio5/OpenJarvis) para Windows.

  Uso, en PowerShell normal (no hace falta administrador):

    irm https://raw.githubusercontent.com/jaio5/OpenJarvis/main/javi/setup-javi.ps1 | iex

  O, si ya tienes el repo clonado:

    powershell -ExecutionPolicy Bypass -File "$HOME\Projects\OpenJarvis\javi\setup-javi.ps1"

  Qué hace:
    1. Comprueba e instala lo necesario (Git, uv, Node 22, Rust, Ollama).
    2. Clona tu fork en %USERPROFILE%\Projects\OpenJarvis (o lo actualiza).
    3. Instala el backend en Python con voz, navegador y control del escritorio.
    4. Elige modelos cuantizados según la memoria de tu gráfica y los descarga.
    5. Escribe la configuración en %USERPROFILE%\.openjarvis (con copia de la anterior).
    6. Compila la app de escritorio con tu tema y la instala (acceso directo "Artemisa").

  Parámetros opcionales (cuando lo ejecutas con -File):
    -SkipModels         no descarga modelos
    -SkipDesktopBuild   no compila la app de escritorio
    -Tier S|M|L|XL      fuerza el tamaño de los modelos
    -FromApp            lo usa el botón "Actualizar desde GitHub": cierra la
                        app antes de actualizar y la vuelve a abrir al final
#>
param(
    [switch] $SkipModels,
    [switch] $SkipDesktopBuild,
    [switch] $FromApp,
    [ValidateSet('', 'S', 'M', 'L', 'XL')] [string] $Tier = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoUrl   = 'https://github.com/jaio5/OpenJarvis.git'
$Upstream  = 'https://github.com/open-jarvis/OpenJarvis.git'
$SrcDir    = Join-Path $HOME 'Projects\OpenJarvis'
$ConfigDir = Join-Path $HOME '.openjarvis'
$LogFile   = Join-Path $env:TEMP 'jarvis-setup.log'

function Say($msg)  { Write-Host "[ARTEMISA] $msg" -ForegroundColor Red }
function Ok($msg)   { Write-Host "   OK  $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "  AVISO $msg" -ForegroundColor Yellow }
function Die($msg)  { Write-Host "  ERROR $msg" -ForegroundColor Magenta; Write-Host "Registro: $LogFile"; throw $msg }

function Update-PathFromRegistry {
    $m = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
    $u = [System.Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = [System.Environment]::ExpandEnvironmentVariables("$m;$u")
    foreach ($extra in @("$HOME\.local\bin", "$HOME\.cargo\bin", "$env:LOCALAPPDATA\Programs\Ollama")) {
        if ((Test-Path $extra) -and ($env:Path -notlike "*$extra*")) { $env:Path = "$extra;$env:Path" }
    }
}

function Has($cmd) { return [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }

function Winget-Install($id, $cmd) {
    if (Has $cmd) { Ok "$cmd ya está instalado"; return }
    if (-not (Has 'winget')) { Die "Falta $cmd y no hay winget para instalarlo. Instálalo a mano y vuelve a ejecutar." }
    Say "Instalando $id..."
    & winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
    Update-PathFromRegistry
    if (-not (Has $cmd)) { Die "No se pudo instalar $id. Instálalo a mano y vuelve a ejecutar." }
    Ok "$cmd instalado"
}

function Test-MsvcLinker {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere)) { return $false }
    $found = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
        -find 'VC\Tools\MSVC\**\bin\Host*\*\link.exe' 2>$null
    foreach ($l in @($found)) { if ($l -and (Test-Path -LiteralPath $l)) { return $true } }
    return $false
}

function Get-VramGB {
    if (Has 'nvidia-smi') {
        try {
            $mb = (& nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
            if ($mb) { return [math]::Round([double]$mb / 1024, 1) }
        } catch { }
    }
    # AMD/Intel: el registro guarda la VRAM real (Win32_VideoController la limita a 4 GB).
    $best = 0
    $keys = Get-ChildItem 'HKLM:\SYSTEM\ControlSet001\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue
    foreach ($k in $keys) {
        $v = (Get-ItemProperty $k.PSPath -Name 'HardwareInformation.qwMemorySize' -ErrorAction SilentlyContinue).'HardwareInformation.qwMemorySize'
        if ($v -and [double]$v -gt $best) { $best = [double]$v }
    }
    return [math]::Round($best / 1GB, 1)
}

Start-Transcript -Path $LogFile -Force | Out-Null
try {
    Write-Host ""
    Write-Host "  ===================================================" -ForegroundColor Red
    Write-Host "   A R T E M I S A   //   INSTALACION DEL SISTEMA" -ForegroundColor Red
    Write-Host "  ===================================================" -ForegroundColor Red
    Write-Host ""

    Update-PathFromRegistry

    if ($FromApp) {
        Say "Cerrando la app para actualizarla..."
        Start-Sleep -Seconds 2
        Get-Process -ErrorAction SilentlyContinue | Where-Object {
            $_.Path -and (
                $_.Path -like "$env:LOCALAPPDATA\Artemisa\*" -or
                $_.Path -like "$env:LOCALAPPDATA\Jarvis\*" -or
                $_.Path -like "$SrcDir\.venv\*"
            )
        } | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }

    # ------------------------------------------------------------------ 1
    Say "Comprobando requisitos..."
    Winget-Install 'Git.Git' 'git'
    if (-not (Has 'uv')) {
        Say "Instalando uv..."
        Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression
        Update-PathFromRegistry
        if (-not (Has 'uv')) { Die "No se pudo instalar uv." }
    }
    Ok "uv listo"
    Winget-Install 'Ollama.Ollama' 'ollama'
    if (-not $SkipDesktopBuild) {
        $nodeOk = $false
        if (Has 'node') {
            $v = (& node -v).TrimStart('v').Split('.')
            $nodeOk = ([int]$v[0] -gt 22) -or ([int]$v[0] -eq 22 -and [int]$v[1] -ge 22)
        }
        if (-not $nodeOk) {
            Say "Instalando Node.js LTS (la app necesita Node 22.22 o superior)..."
            & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
            Update-PathFromRegistry
        }
        Ok "Node $(& node -v)"
        Winget-Install 'Rustlang.Rustup' 'cargo'
    }
    if (-not (Test-MsvcLinker)) {
        Die @"
Faltan las herramientas de C++ de Visual Studio (las necesita la extensión de Rust).
Instálalas con este comando (descarga grande y pide permiso de administrador) y vuelve a ejecutar:

  winget install --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
"@
    }
    Ok "Herramientas de C++ presentes"

    # ------------------------------------------------------------------ 2
    if (Test-Path (Join-Path $SrcDir '.git')) {
        Say "Actualizando tu fork en $SrcDir..."
        Push-Location $SrcDir
        & git pull --ff-only
        if ($LASTEXITCODE -ne 0) { Warn "No se pudo actualizar (¿tienes cambios sin subir?). Sigo con lo que hay." }
        Pop-Location
    } else {
        Say "Clonando tu fork en $SrcDir..."
        New-Item -ItemType Directory -Force -Path (Split-Path $SrcDir) | Out-Null
        & git clone $RepoUrl $SrcDir
        if ($LASTEXITCODE -ne 0) { Die "git clone falló." }
    }
    Push-Location $SrcDir
    $remotes = & git remote
    if ($remotes -notcontains 'upstream') { & git remote add upstream $Upstream }
    # La compilación regenera este archivo; que no cuente como cambio tuyo.
    & git update-index --assume-unchanged frontend/tsconfig.tsbuildinfo 2>$null
    Pop-Location
    [System.Environment]::SetEnvironmentVariable('OPENJARVIS_ROOT', $SrcDir, 'User')
    $env:OPENJARVIS_ROOT = $SrcDir
    Ok "Código en $SrcDir (remoto 'upstream' = repo original)"

    # ------------------------------------------------------------------ 3
    Say "Instalando el backend (Python, voz, navegador, control del escritorio). Tarda unos minutos..."
    Push-Location $SrcDir
    & uv python install 3.12 | Out-Null
    & uv sync --python 3.12 --extra desktop --extra inference-cloud --extra inference-google --extra voice --extra browser --extra desktop-control --extra tools-search --group desktop-native
    if ($LASTEXITCODE -ne 0) { Pop-Location; Die "uv sync falló. Mira el registro." }
    Say "Instalando el navegador Chromium para Artemisa..."
    & uv run playwright install chromium
    if ($LASTEXITCODE -ne 0) { Warn "No se pudo instalar Chromium; las herramientas browser_* no funcionarán hasta que ejecutes 'uv run playwright install chromium'." }
    Pop-Location
    Ok "Backend instalado"

    # ------------------------------------------------------------------ 4
    $vram = Get-VramGB
    if (-not $Tier) {
        if ($vram -ge 20) { $Tier = 'XL' } elseif ($vram -ge 12) { $Tier = 'L' } elseif ($vram -ge 7.5) { $Tier = 'M' } else { $Tier = 'S' }
    }
    $tiers = @{
        'XL' = @{ code = 'qwen2.5-coder:32b'; reasoning = 'qwen3:32b'; general = 'qwen3:30b'; fast = 'qwen3:4b';   vision = 'qwen2.5vl:7b' }
        'L'  = @{ code = 'qwen2.5-coder:14b'; reasoning = 'qwen3:14b'; general = 'qwen3:14b'; fast = 'qwen3:4b';   vision = 'qwen2.5vl:7b' }
        'M'  = @{ code = 'qwen2.5-coder:7b';  reasoning = 'qwen3:8b';  general = 'qwen3:8b';  fast = 'qwen3:1.7b'; vision = 'qwen2.5vl:3b' }
        'S'  = @{ code = 'qwen2.5-coder:3b';  reasoning = 'qwen3:4b';  general = 'qwen3:4b';  fast = 'qwen3:1.7b'; vision = '' }
    }
    $roles = $tiers[$Tier]
    Say "GPU: $vram GB de VRAM -> perfil $Tier"
    foreach ($r in 'general', 'code', 'reasoning', 'fast', 'vision') {
        if ($roles[$r]) { Write-Host ("        {0,-10} {1}" -f $r, $roles[$r]) }
    }

    # ------------------------------------------------------------------ 5
    New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
    # Carpeta de trabajo de Artemisa para los archivos que cree.
    New-Item -ItemType Directory -Force -Path (Join-Path $HOME 'Documents\Artemisa') | Out-Null
    # Copia de seguridad de la configuración anterior: solo se guarda la
    # última (*.anterior), para no ir acumulando archivos en cada actualización.
    foreach ($f in 'config.toml', 'SOUL.md', 'model_roles.toml') {
        $p = Join-Path $ConfigDir $f
        if (Test-Path $p) { Copy-Item $p "$p.anterior" -Force }
    }
    Get-ChildItem $ConfigDir -Filter '*.antes-*' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $cfg = [IO.File]::ReadAllText((Join-Path $SrcDir 'javi\config.toml'), $utf8)
    $cfg = $cfg.Replace('{{GENERAL}}', $roles.general).Replace('{{FAST}}', $roles.fast)
    [IO.File]::WriteAllText((Join-Path $ConfigDir 'config.toml'), $cfg, $utf8)
    Copy-Item (Join-Path $SrcDir 'javi\SOUL.md') (Join-Path $ConfigDir 'SOUL.md') -Force
    $rolesToml = @"
# Modelo que usa Artemisa para cada tipo de tarea cuando eliges "auto".
# Puedes poner cualquier modelo instalado en Ollama, incluidos los de
# Hugging Face (ollama pull hf.co/usuario/modelo:Q4_K_M).
# Se relee solo al guardar; no hace falta reiniciar.
#
# También vale un modelo en la nube de OpenCode (Ajustes > OpenCode), por
# ejemplo code = "opencode-go/kimi-k3". Si la nube falla, Artemisa vuelve
# sola al modelo local de "general". Lo normal es dejar aquí modelos locales
# y que la sección [cloud] de abajo decida cuándo merece la pena la nube.

[roles]
code = "$($roles.code)"
reasoning = "$($roles.reasoning)"
general = "$($roles.general)"
fast = "$($roles.fast)"
vision = "$($roles.vision)"

[keywords]
# Palabras extra que fuerzan un rol, por ejemplo:
# code = ["arduino", "esp32", "roblox"]
code = []
reasoning = []

# Nube para lo difícil (OpenCode Go). Con "auto", van a la nube:
#   - código o razonamiento con complejidad >= min_complexity (0.0 a 1.0;
#     una pregunta corta ronda 0.1-0.2, un encargo largo de varios pasos 0.4+);
#   - órdenes al agente con herramientas largas o de varios pasos.
# Lo rápido, lo general y las imágenes siguen siempre en local.
# Privacidad (manda sobre todo lo anterior): con documentos adjuntos,
# imágenes o en un proyecto marcado como privado, NUNCA se usa la nube.
# Si la nube no está disponible (sin clave, clave caducada, sin red) se usa
# el modelo local sin errores. Pon enabled = false para no usarla nunca.
[cloud]
enabled = true
min_complexity = 0.35
# Modelo fijo por tipo de tarea (opcional; si no está disponible se usa la
# lista de preferencia). Sin prefijo se entiende OpenCode Go (opencode-go/...);
# para OpenCode Zen (pago por uso) escribe el id completo: "opencode/...".
# code = "opencode-go/kimi-k3"
# reasoning = "opencode-go/deepseek-v4-pro"
# agent = "opencode-go/kimi-k3"

# Preferencia por tipo: se usa el primero que ofrezca tu suscripción.
[cloud.prefer]
code = ["kimi-k3", "glm-5.3", "deepseek-v4-pro", "qwen3.8-max"]
reasoning = ["deepseek-v4-pro", "kimi-k3", "glm-5.3", "qwen3.8-max"]
agent = ["kimi-k3", "glm-5.3", "qwen3.8-max", "deepseek-v4-pro"]
"@
    [IO.File]::WriteAllText((Join-Path $ConfigDir 'model_roles.toml'), $rolesToml, $utf8)
    Ok "Configuración escrita en $ConfigDir (copia de la anterior en *.anterior)"

    # ------------------------------------------------------------------ 4b
    if (-not $SkipModels) {
        $ollamaUp = $false
        try { Invoke-RestMethod http://127.0.0.1:11434/api/version -TimeoutSec 3 | Out-Null; $ollamaUp = $true } catch { }
        if (-not $ollamaUp) {
            Say "Arrancando Ollama..."
            Start-Process -WindowStyle Hidden ollama 'serve'
            Start-Sleep -Seconds 4
        }
        $models = @($roles.Values | Where-Object { $_ } | Select-Object -Unique)
        Say "Descargando modelos cuantizados (Q4_K_M): $($models -join ', ')"
        Say "Puede tardar bastante según tu conexión. Si lo cortas, vuelve a ejecutar el script y sigue donde lo dejó."
        foreach ($m in $models) {
            Say "ollama pull $m"
            & ollama pull $m
            if ($LASTEXITCODE -ne 0) { Warn "No se pudo descargar $m; podrás bajarlo luego desde la app." }
        }
    }

    # ------------------------------------------------------------------ 6
    if (-not $SkipDesktopBuild) {
        Say "Compilando la app de escritorio con tu tema (la primera vez tarda 10-20 minutos)..."
        Push-Location (Join-Path $SrcDir 'frontend')
        & npx -y npm@11.19.0 ci
        if ($LASTEXITCODE -ne 0) { Pop-Location; Die "npm ci falló." }
        & npx -y npm@11.19.0 run tauri -- build --bundles nsis
        if ($LASTEXITCODE -ne 0) { Pop-Location; Die "La compilación de la app falló. Mira el registro." }
        $installer = Get-ChildItem 'src-tauri\target\release\bundle\nsis\*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        Pop-Location
        if (-not $installer) { Die "No encuentro el instalador compilado." }
        # La app se llamaba "Jarvis": la desinstalo y quito su acceso directo.
        $oldUninst = Join-Path $env:LOCALAPPDATA 'Jarvis\uninstall.exe'
        if (Test-Path $oldUninst) {
            Say "Quitando la versión anterior (Jarvis)..."
            Start-Process -FilePath $oldUninst -ArgumentList '/S' -Wait
        }
        $oldLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Jarvis.lnk'
        if (Test-Path $oldLnk) { Remove-Item $oldLnk -Force }
        Say "Instalando $($installer.Name)..."
        Start-Process -FilePath $installer.FullName -ArgumentList '/S' -Wait
        # No dejar instaladores sueltos: se borran una vez instalada la app.
        Get-ChildItem (Join-Path $SrcDir 'frontend\src-tauri\target\release\bundle') -Recurse -Include '*-setup.exe' -ErrorAction SilentlyContinue |
            Remove-Item -Force -ErrorAction SilentlyContinue
        $exe = Get-ChildItem "$env:LOCALAPPDATA\Artemisa\*.exe", "$env:ProgramFiles\Artemisa\*.exe" -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notlike 'uninstall*' } | Select-Object -First 1
        if ($exe) {
            $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Artemisa.lnk'
            $sh = New-Object -ComObject WScript.Shell
            $s = $sh.CreateShortcut($lnk)
            $s.TargetPath = $exe.FullName
            $s.WorkingDirectory = $exe.DirectoryName
            $s.Save()
            Ok "Acceso directo creado en el escritorio: Artemisa"
        } else {
            Warn "Instalada, pero no encuentro el .exe para el acceso directo. Búscala en el menú Inicio como 'Artemisa'."
        }
    }

    if ($FromApp) {
        $app = Get-ChildItem "$env:LOCALAPPDATA\Artemisa\*.exe" -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notlike 'uninstall*' } | Select-Object -First 1
        if ($app) { Say "Abriendo Artemisa..."; Start-Process $app.FullName }
        $script:CloseWhenDone = $true
    }

    Write-Host ""
    Say "Sistema listo."
    Write-Host "   - Abre 'Artemisa' desde el escritorio. En el selector de modelo elige 'auto'."
    Write-Host "   - El primer arranque termina de preparar el backend; espera a que salga el chat."
    Write-Host "   - Código: $SrcDir  (rama main = tus cambios; 'git fetch upstream' trae novedades del original)"
    Write-Host "   - Modelos por tarea: $ConfigDir\model_roles.toml"
    Write-Host "   - Personalidad: $ConfigDir\SOUL.md"
    Write-Host ""
}
finally {
    Stop-Transcript | Out-Null
}
# Desde el botón de la app: si todo fue bien, la ventana se cierra sola.
# Si algo falló, se queda abierta para que se vea el error.
if ($script:CloseWhenDone) {
    Start-Sleep -Seconds 3
    [Environment]::Exit(0)
}
