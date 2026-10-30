// Tauri 壳的公共入口：桌面端由 main.rs 调用，Android/iOS 由生成的移动端工程通过
// `mobile_entry_point` 导出的 start_app 符号调用（CLI 会检查这个符号是否存在）。
// 记账内核（core/）全部跑在前端 JS 里，Rust 侧没有任何记账命令，
// 只负责开窗、注册 fs/dialog 能力，并把账本里记录的账单目录授予 WebView。
use std::fs;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

/// 目录选择器给出的授权只覆盖它自己那一层，子目录里的账单读不到（实测：根目录 27 个 CSV
/// 能读，`xlsx/` 子目录里 23 个全被拒）。而账本里存着用户确认过的目录，
/// 所以按 state.json 的 folders 递归重授——路径来自本应用私目录里的账本，不来自前端字符串。
fn grant_from_ledger(app: &tauri::AppHandle) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let Ok(text) = fs::read_to_string(dir.join("state.json")) else { return };
    let Ok(serde_json::Value::Object(fields)) = serde_json::from_str(&text) else { return };
    let Some(folders) = fields.get("folders").and_then(|v| v.as_array()) else { return };
    let Some(scope) = app.try_fs_scope() else { return };
    for folder in folders.iter().filter_map(|f| f.as_str()) {
        let _ = scope.allow_directory(folder, true);
    }
}

#[tauri::command]
fn grant_ledger_folders(app: tauri::AppHandle) {
    grant_from_ledger(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![grant_ledger_folders])
        .setup(|app| {
            grant_from_ledger(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("个人记账看板启动失败");
}
