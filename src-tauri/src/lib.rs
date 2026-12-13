//! ABA3D Visor CBCT — carcasa de escritorio.
//! El visor es la app web (carpeta dist). Rust solo entrega archivos locales:
//! - modo pendrive: busca un estudio DICOM junto al ejecutable y lo abre solo;
//! - arrastrar y soltar carpetas sobre la ventana;
//! - archivo de exámenes en C:\DATA (copia de los DICOM vistos y sus medidas).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State};

/// Rutas que el usuario (o el modo pendrive) autorizó leer en esta sesión.
#[derive(Default)]
struct Allowed(Mutex<Vec<PathBuf>>);

const MAX_FILES: usize = 20_000;
const SKIP_DIRS: &[&str] = &["$recycle.bin", "system volume information", "windows", "program files", "viewer", "ABA3D Viewer"];

fn collect(dir: &Path, out: &mut Vec<PathBuf>, depth: usize) {
    if depth > 8 || out.len() >= MAX_FILES {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_lowercase();
        if p.is_dir() {
            if !SKIP_DIRS.iter().any(|s| s.to_lowercase() == name) {
                collect(&p, out, depth + 1);
            }
        } else if p.is_file() {
            let skip_ext = [
                "exe", "dll", "txt", "ini", "inf", "htm", "html", "xml", "pdf", "jpg", "jpeg", "png", "bmp",
                "js", "css", "json", "ico", "lnk", "bat", "cmd", "zip", "rar", "7z", "mp4", "avi", "log",
            ];
            let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
            if !skip_ext.contains(&ext.as_str()) {
                out.push(p);
            }
        }
        if out.len() >= MAX_FILES {
            return;
        }
    }
}

/// ¿Es un archivo DICOM Part 10? (prefijo "DICM" en el byte 128)
fn is_dicom(p: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = fs::File::open(p) else { return false };
    let mut b = [0u8; 132];
    f.read_exact(&mut b).is_ok() && &b[128..132] == b"DICM"
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(|p| p.to_path_buf())
}

/// ¿El programa está instalado (con desinstalador junto al .exe)? Solo entonces se usa C:\DATA.
fn is_installed() -> bool {
    exe_dir().map(|d| d.join("uninstall.exe").is_file()).unwrap_or(false)
}

fn is_zip(p: &Path) -> bool {
    p.extension().map(|x| x.to_string_lossy().eq_ignore_ascii_case("zip")).unwrap_or(false)
}

/// Archivos pasados al abrir el programa ("Abrir con…", arrastrar sobre el ícono, acceso directo).
fn arg_paths(allowed: &State<Allowed>) -> Vec<String> {
    let mut out = vec![];
    for a in std::env::args().skip(1) {
        let p = PathBuf::from(&a);
        if p.is_dir() {
            let mut v = vec![];
            collect(&p, &mut v, 0);
            for f in fs::read_dir(&p).into_iter().flatten().flatten() {
                if is_zip(&f.path()) {
                    v.push(f.path());
                }
            }
            out.extend(v.into_iter().filter(|f| is_zip(f) || is_dicom(f)));
            allowed.0.lock().unwrap().push(p);
        } else if p.is_file() && (is_zip(&p) || is_dicom(&p)) {
            allowed.0.lock().unwrap().push(p.clone());
            out.push(p);
        }
    }
    out.into_iter().map(|p| p.to_string_lossy().to_string()).collect()
}

/// Modo disco (pendrive/DVD): si junto al .exe hay un ZIP o una carpeta con DICOM (DICOM, IMAGES,
/// Estudio, o la raíz de la unidad), devuelve sus archivos. Si el programa se abrió con un archivo
/// o carpeta como argumento, se usa eso. En la carpeta de instalación no se busca nada.
#[tauri::command]
fn autoload_paths(allowed: State<Allowed>) -> Vec<String> {
    let args = arg_paths(&allowed);
    if !args.is_empty() {
        return args;
    }
    let Some(dir) = exe_dir() else { return vec![] };
    let lower = dir.to_string_lossy().to_lowercase();
    if is_installed() || lower.contains("appdata") || lower.contains("program files") {
        return vec![]; // instalado: no hay estudio junto al programa
    }
    // ZIP junto al ejecutable (examen comprimido entregado con el visor)
    let zips: Vec<PathBuf> = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_zip(p))
        .collect();
    if !zips.is_empty() {
        allowed.0.lock().unwrap().extend(zips.clone());
        return zips.into_iter().map(|p| p.to_string_lossy().to_string()).collect();
    }
    let mut roots: Vec<PathBuf> = ["DICOM", "dicom", "IMAGES", "Estudio", "ESTUDIO", "Study"]
        .iter()
        .map(|n| dir.join(n))
        .filter(|p| p.is_dir())
        .collect();
    if let Some(parent) = dir.parent() {
        for n in ["DICOM", "IMAGES", "Estudio"] {
            let p = parent.join(n);
            if p.is_dir() {
                roots.push(p);
            }
        }
    }
    if roots.is_empty() && dir.join("DICOMDIR").is_file() {
        roots.push(dir.clone());
    }
    if roots.is_empty() {
        return vec![];
    }
    let mut files = vec![];
    for r in &roots {
        collect(r, &mut files, 0);
    }
    let files: Vec<PathBuf> = files.into_iter().filter(|p| is_dicom(p)).collect();
    if files.is_empty() {
        return vec![];
    }
    allowed.0.lock().unwrap().extend(roots);
    files.into_iter().map(|p| p.to_string_lossy().to_string()).collect()
}

/// Expande carpetas soltadas sobre la ventana a la lista de archivos DICOM.
#[tauri::command]
fn expand_paths(paths: Vec<String>, allowed: State<Allowed>) -> Vec<String> {
    let mut out = vec![];
    let mut roots = vec![];
    for s in paths {
        let p = PathBuf::from(&s);
        if p.is_dir() {
            collect(&p, &mut out, 0);
            roots.push(p);
        } else if p.is_file() {
            roots.push(p.clone());
            out.push(p);
        }
    }
    allowed.0.lock().unwrap().extend(roots);
    out.into_iter()
        .filter(|p| {
            is_dicom(p) || p.extension().map(|x| x.to_string_lossy().eq_ignore_ascii_case("zip")).unwrap_or(false)
        })
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

/// Guarda un texto de diagnóstico en Descargas (ABA3D-diagnostico.txt).
#[tauri::command]
fn save_text(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("datos no válidos".into());
    };
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let path = dir.join("ABA3D-diagnostico.txt");
    fs::write(&path, data).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Cierra el programa.
#[tauri::command]
fn exit_app(app: AppHandle) {
    app.exit(0);
}

/// Lee un archivo (solo dentro de rutas autorizadas) y lo entrega como binario.
#[tauri::command]
fn read_file(path: String, allowed: State<Allowed>) -> Result<Response, String> {
    let p = PathBuf::from(&path);
    let ok = allowed.0.lock().unwrap().iter().any(|root| p.starts_with(root));
    if !ok {
        return Err("ruta no autorizada".into());
    }
    fs::read(&p).map(Response::new).map_err(|e| e.to_string())
}

/// Guarda una imagen PNG en la carpeta Descargas y devuelve la ruta completa.
#[tauri::command]
fn save_image(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("datos no válidos".into());
    };
    let raw = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("ABA3D-imagen.png");
    // solo letras, números y . _ -  (sin rutas)
    let mut name: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' { c } else { '_' })
        .collect();
    if !name.to_lowercase().ends_with(".png") {
        name.push_str(".png");
    }
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let path = dir.join(&name);
    fs::write(&path, data).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

// ------------------------------------------------------------------ archivo de exámenes (C:\DATA)

/// Carpeta de exámenes: C:\DATA en Windows (en otros sistemas, ~/ABA3D-DATA, solo para desarrollo).
fn data_root() -> PathBuf {
    if cfg!(windows) {
        let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        PathBuf::from(format!("{}\\DATA", drive))
    } else {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        PathBuf::from(home).join("ABA3D-DATA")
    }
}

/// Solo letras, números, guion y guion bajo (nombre de carpeta de un examen).
fn safe_id(id: &str) -> Option<String> {
    let ok = !id.is_empty() && id.len() <= 120 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then(|| id.to_string())
}

/// Nombre de archivo dentro de un examen: "aba3d.json", "medidas.json" o "dicom/NNNNNN.dcm".
fn safe_name(name: &str) -> Option<PathBuf> {
    if name == "aba3d.json" || name == "medidas.json" {
        return Some(PathBuf::from(name));
    }
    let f = name.strip_prefix("dicom/")?;
    let ok = !f.is_empty() && f.len() <= 64 && f.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-') && !f.starts_with('.');
    ok.then(|| PathBuf::from("dicom").join(f))
}

#[derive(serde::Serialize)]
struct DataInfo {
    enabled: bool,
    root: String,
}

/// ¿Se guardan los exámenes? Solo con el programa instalado (el modo disco no escribe en el equipo).
#[tauri::command]
fn data_info() -> DataInfo {
    DataInfo { enabled: is_installed() || std::env::var("ABA3D_DATA").is_ok(), root: data_root().to_string_lossy().to_string() }
}

/// Lista los exámenes guardados (contenido de cada aba3d.json, con su carpeta en "id").
#[tauri::command]
fn data_list() -> Vec<serde_json::Value> {
    let mut out = vec![];
    for e in fs::read_dir(data_root()).into_iter().flatten().flatten() {
        let p = e.path();
        let Ok(txt) = fs::read_to_string(p.join("aba3d.json")) else { continue };
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        if let Some(o) = v.as_object_mut() {
            o.insert("id".into(), serde_json::Value::String(e.file_name().to_string_lossy().to_string()));
        }
        out.push(v);
    }
    out
}

/// Rutas de los DICOM de un examen guardado (y las autoriza para leerlas).
#[tauri::command]
fn data_files(id: String, allowed: State<Allowed>) -> Result<Vec<String>, String> {
    let id = safe_id(&id).ok_or("examen no válido")?;
    let dir = data_root().join(id).join("dicom");
    let mut files: Vec<String> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    files.sort();
    allowed.0.lock().unwrap().push(dir);
    Ok(files)
}

/// Escribe un archivo de un examen. Cabeceras: x-id (carpeta) y x-name (archivo).
#[tauri::command]
fn data_write(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("datos no válidos".into());
    };
    let h = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let id = safe_id(&h("x-id")).ok_or("examen no válido")?;
    let name = safe_name(&h("x-name")).ok_or("nombre no válido")?;
    let path = data_root().join(id).join(name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, data).map_err(|e| e.to_string())
}

/// Lee un archivo de texto de un examen (aba3d.json o medidas.json).
#[tauri::command]
fn data_read_text(id: String, name: String) -> Result<String, String> {
    let id = safe_id(&id).ok_or("examen no válido")?;
    if name != "aba3d.json" && name != "medidas.json" {
        return Err("nombre no válido".into());
    }
    fs::read_to_string(data_root().join(id).join(name)).map_err(|e| e.to_string())
}

/// Borra un examen guardado (solo carpetas creadas por ABA3D, con aba3d.json).
#[tauri::command]
fn data_delete(id: String) -> Result<(), String> {
    let id = safe_id(&id).ok_or("examen no válido")?;
    let dir = data_root().join(id);
    if !dir.join("aba3d.json").is_file() {
        return Err("no es un examen de ABA3D".into());
    }
    fs::remove_dir_all(dir).map_err(|e| e.to_string())
}

/// Borra las cachés gráficas de WebView2 de ABA3D antes de abrir la ventana.
/// Una caché de shaders dañada puede dejar las vistas en negro en los arranques siguientes.
fn limpiar_cache_grafica() {
    if let Ok(base) = std::env::var("LOCALAPPDATA") {
        let eb = PathBuf::from(base).join("cl.aba3d.viewer").join("EBWebView");
        for sub in ["Default\\GPUCache", "Default\\DawnCache", "Default\\DawnGraphiteCache", "Default\\DawnWebGPUCache", "GrShaderCache", "ShaderCache", "GraphiteDawnCache", "Default\\Code Cache"] {
            let _ = fs::remove_dir_all(eb.join(sub));
        }
    }
    // sin caché de shaders en disco (los parámetros se aplican al crear el WebView2)
    if std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_err() {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--disable-gpu-shader-disk-cache");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    limpiar_cache_grafica();
    tauri::Builder::default()
        .manage(Allowed::default())
        .invoke_handler(tauri::generate_handler![autoload_paths, expand_paths, read_file, save_image, save_text, exit_app, data_info, data_list, data_files, data_write, data_read_text, data_delete])
        .run(tauri::generate_context!())
        .expect("error al iniciar ABA3D Viewer");
}
