//! The editors (and Finder) an `Open in` control can launch.

/// An editor (or Finder) the `Open in` split button can launch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorTarget {
    Cursor,
    VsCode,
    Zed,
    Finder,
}

impl EditorTarget {
    pub const ALL: [Self; 4] = [Self::Cursor, Self::VsCode, Self::Zed, Self::Finder];

    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Cursor => "Cursor",
            Self::VsCode => "VS Code",
            Self::Zed => "Zed",
            Self::Finder => "Finder",
        }
    }

    /// macOS application bundle name passed to `open -a` (`None` opens the folder in Finder).
    #[must_use]
    pub fn app_name(self) -> Option<&'static str> {
        match self {
            Self::Cursor => Some("Cursor"),
            Self::VsCode => Some("Visual Studio Code"),
            Self::Zed => Some("Zed"),
            Self::Finder => None,
        }
    }

    /// Editor brand marks are not in the asset set yet; editors use the `code` concept.
    #[must_use]
    pub fn icon(self) -> &'static str {
        match self {
            Self::Finder => "superhero/folder-open.svg",
            _ => "superhero/code.svg",
        }
    }

    /// Whether the app bundle exists in `/Applications` or `~/Applications`.
    #[must_use]
    pub fn installed(self) -> bool {
        let Some(app) = self.app_name() else {
            return true;
        };
        let bundle = format!("{app}.app");
        if std::path::Path::new("/Applications").join(&bundle).exists() {
            return true;
        }
        std::env::var_os("HOME").is_some_and(|home| {
            std::path::Path::new(&home)
                .join("Applications")
                .join(&bundle)
                .exists()
        })
    }
}

impl EditorTarget {
    /// `preferred`, else the first installed editor (Finder last).
    #[must_use]
    pub fn resolve(preferred: Option<Self>) -> Self {
        preferred.unwrap_or_else(|| {
            Self::ALL
                .into_iter()
                .find(|e| e.installed())
                .unwrap_or(Self::Finder)
        })
    }
}
