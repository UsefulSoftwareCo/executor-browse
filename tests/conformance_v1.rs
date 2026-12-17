//! Thin black-box Rust integration wrapper around `scripts/conformance-oracle.mjs`.
//!
//! Intentionally has ZERO internal crate imports so it compiles cleanly against
//! any `sq` binary implementation and tests the daemon strictly as a black box
//! against `docs/unification-contract.md`.

use std::path::PathBuf;
use std::process::Command;

fn run_oracle_suite(suite_id: &str) {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script_path = manifest_dir.join("scripts").join("conformance-oracle.mjs");
    let sq_bin = env!("CARGO_BIN_EXE_sq");

    let output = Command::new("node")
        .arg(&script_path)
        .arg("--bin")
        .arg(sq_bin)
        .arg("--filter")
        .arg(format!("^{suite_id}$"))
        .current_dir(&manifest_dir)
        .output()
        .unwrap_or_else(|err| {
            panic!(
                "failed to spawn `node {}`: {err}",
                script_path.display()
            )
        });

    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        panic!(
            "conformance oracle suite `{suite_id}` failed (exit {:?}):\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}",
            output.status.code()
        );
    }
}

#[test]
fn conformance_v1_auth_and_health() {
    run_oracle_suite("auth-health");
}

#[test]
fn conformance_v1_vault_isolation_and_encryption() {
    run_oracle_suite("vault-isolation-encryption");
}

#[test]
fn conformance_v1_site_bundles_and_conflicts() {
    run_oracle_suite("site-bundles-conflicts");
}

#[test]
fn conformance_v1_cooperative_flush_and_handoff() {
    run_oracle_suite("cooperative-flush-handoff");
}

#[test]
fn conformance_v1_bookmarks_history_and_tombstones() {
    run_oracle_suite("bookmarks-history-tombstones");
}

#[test]
fn conformance_v1_p2p_selective_vault_and_partition() {
    run_oracle_suite("p2p-selective-vault-partition");
}

#[test]
fn conformance_v1_shell_rpc_scoped_tokens_and_mcp() {
    run_oracle_suite("shell-rpc-agent-mcp");
}
