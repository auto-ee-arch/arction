//! Playwright transport for the real desktop command handlers and project watcher.
#[path = "../tests/common/mod.rs"]
mod common;

use std::io::{self, BufRead};

fn main() {
    let (_app, webview) = common::build_test_app(None);
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let (cmd, args): (String, serde_json::Value) = serde_json::from_str(&line).unwrap();
        let response = common::invoke_ipc(&webview, &cmd, args);
        println!("{}", serde_json::to_string(&response).unwrap());
    }
}
