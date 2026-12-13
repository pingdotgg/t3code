fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/process_identities.c");
        println!("cargo:rerun-if-changed=src/volume_capacity.c");
        cc::Build::new()
            .file("src/process_identities.c")
            .file("src/volume_capacity.c")
            .compile("process_identities");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
    }
}
