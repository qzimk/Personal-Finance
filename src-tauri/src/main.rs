// 桌面端二进制入口：Windows 下不开控制台窗口，实际构建在 lib.rs 的 run()。
// 移动端不经过这个文件——Android/iOS 直接调 lib.rs 里带 mobile_entry_point 的 run()。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    personal_finance_lib::run()
}
