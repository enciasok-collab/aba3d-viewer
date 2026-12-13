//! ABA3D Visor CBCT — carcasa de escritorio.
//! El visor es la app web (carpeta dist). Rust solo entrega archivos locales:
//! - modo pendrive: busca un estudio DICOM junto al ejecutable y lo abre solo;
//! - arrastrar y soltar carpetas sobre la ventana.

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

/// Modo pendrive: si junto al .exe hay una carpeta con DICOM (DICOM, IMAGES, Estudio, o la raíz
/// de la unidad), devuelve sus archivos. No busca en la carpeta de instalación normal.
#[tauri::command]
fn autoload_paths(allowed: State<Allowed>) -> Vec<String> {
    let Some(dir) = exe_dir() else { return vec![] };
    let lower = dir.to_string_lossy().to_lowercase();
    if lower.contains("appdata") || lower.contains("program files") {
        return vec![]; // instalado: no hay estudio junto al programa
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
        .invoke_handler(tauri::generate_handler![autoload_paths, expand_paths, read_file, save_image, save_text, exit_app])
        .run(tauri::generate_context!())
        .expect("error al iniciar ABA3D Viewer");
}
