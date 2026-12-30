//! Cross-platform dev installer, uninstaller, and environment diagnostics (`doctor`).

pub mod browsers;
pub mod doctor;
pub mod error;
pub mod nmh;

pub use browsers::{
    BrowserKind, HostEnv, NativeMessagingLocation, Platform, detect_installed_browsers,
    detect_unsupported_hints, manifest_filename_for, resolve_nmh_location,
};
pub use doctor::{
    BinaryCheck, DoctorOptions, DoctorReport, LiveProfilesCheck, NmhRegistrationCheck,
    RuntimeDirCheck, SunPathCheck, check_sun_path_len, run_doctor, run_doctor_with_platform,
};
pub use error::InstallError;
pub use nmh::{
    InstallOptions, InstallReport, InstalledRegistration, NATIVE_MESSAGING_DESCRIPTION,
    NATIVE_MESSAGING_HOST_NAME, NmhManifest, RegistryAccess, SystemRegistry, UninstallOptions,
    UninstallReport, build_nmh_manifest, install_dev, install_dev_with_platform,
    registry_value_matches_manifest, uninstall_dev, uninstall_dev_with_platform,
    validate_binary_path, validate_extension_id, write_file_atomic,
};
