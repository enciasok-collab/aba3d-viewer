// Evita la ventana de consola en Windows (release)
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    aba3d_viewer_lib::run()
}
