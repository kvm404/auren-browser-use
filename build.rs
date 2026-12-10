fn main() {
    let files = ["manifest.json", "background.js", "popup.html", "popup.css", "popup.js", "icon-16.png", "icon-32.png", "icon-48.png", "icon-128.png"];
    for f in files.map(|f| format!("extension/dist/{f}")) {
        println!("cargo:rerun-if-changed={f}");
        if !std::path::Path::new(&f).is_file() {
            eprintln!("build the extension first: (cd extension && npm install && node build.mjs)");
            std::process::exit(1);
        }
    }
}
