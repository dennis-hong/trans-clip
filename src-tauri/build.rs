fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/accessibility_guide.m");
        cc::Build::new()
            .file("src/accessibility_guide.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("accessibility_guide");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
    }
    tauri_build::build()
}
