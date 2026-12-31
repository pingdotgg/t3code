//! Every crate in `Cargo.lock` ships inside the helper, so its license has to ship too.

#[test]
fn lists_the_license_of_every_locked_crate() {
    let directory = env!("CARGO_MANIFEST_DIR");
    let lock = std::fs::read_to_string(format!("{directory}/Cargo.lock")).unwrap();
    let notices = std::fs::read_to_string(format!("{directory}/THIRD_PARTY_NOTICES.txt")).unwrap();
    let field = |package: &str, name: &str| {
        let line = package.lines().find_map(|line| line.strip_prefix(name))?;
        Some(
            line.trim_matches(|ch| ch == '"' || ch == ' ' || ch == '=')
                .to_owned(),
        )
    };
    let missing: Vec<String> = lock
        .split("[[package]]")
        .skip(1)
        // Only this crate has no registry source.
        .filter(|package| field(package, "source").is_some())
        .map(|package| {
            format!(
                "{} {}",
                field(package, "name").unwrap(),
                field(package, "version").unwrap()
            )
        })
        .filter(|crate_version| {
            !notices.lines().any(|line| {
                line.strip_prefix(crate_version.as_str())
                    .is_some_and(|rest| rest.starts_with(" ("))
            })
        })
        .collect();
    assert!(
        missing.is_empty(),
        "run `vp run licenses:sync:desktop-remote`: \
         THIRD_PARTY_NOTICES.txt lacks {missing:?}"
    );
}
