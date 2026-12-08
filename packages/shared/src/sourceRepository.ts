/**
 * The fork's GitHub repository. Its releases, install scripts, issues and docs stand in for
 * T3 Code's, so nothing installs or updates to T3 Code over this fork.
 */
export const SOURCE_REPOSITORY = "CreeJee/context-generactive-t3code";
export const SOURCE_REPOSITORY_URL = `https://github.com/${SOURCE_REPOSITORY}`;
export const SOURCE_RELEASES_URL = `${SOURCE_REPOSITORY_URL}/releases`;
const SOURCE_RAW_URL = `https://raw.githubusercontent.com/${SOURCE_REPOSITORY}/main`;
/** T3 Code serves these from t3.codes; the fork serves the same files from its default branch. */
export const INSTALL_SCRIPT_URL = `${SOURCE_RAW_URL}/scripts/install.sh`;
export const INSTALL_POWERSHELL_SCRIPT_URL = `${SOURCE_RAW_URL}/scripts/install.ps1`;
