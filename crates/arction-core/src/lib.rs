pub mod diagnostics;
pub mod loader;
pub mod model;
pub mod validator;

pub use diagnostics::{CheckReport, CheckStatus, CheckSummary, Diagnostic, EntityCounts, Severity};
pub use loader::check_project;
