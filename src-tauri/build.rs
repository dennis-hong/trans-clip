fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/accessibility_guide.m");
        println!("cargo:rerun-if-changed=src/pasteboard.m");
        println!("cargo:rerun-if-changed=src/image_export.m");
        cc::Build::new()
            .file("src/accessibility_guide.m")
            .file("src/pasteboard.m")
            .file("src/image_export.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("accessibility_guide");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=ImageIO");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
    }
    tauri_build::build()
}
