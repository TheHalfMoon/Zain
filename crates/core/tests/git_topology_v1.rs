#![forbid(unsafe_code)]

//! S2 Git-topology qualification suite for the v45-authorized product tranche.
//!
//! This suite exercises the actual current checkout through the closed adapter,
//! executable-spoof refusal, cancellation/reaping, machine-output parsing,
//! repository non-mutation, a real linked worktree (S2-I006), a real
//! submodule/superproject (S2-I007), a real bare repository, and the
//! `safe.directory` no-auto-bypass invariant. It does not pretend to prove
//! unavailable evidence: a real end-to-end ownership-based dubious-ownership
//! refusal is not exercisable on GitHub-hosted runners (their `/etc/gitconfig`
//! sets `safe.directory = *` and the adapter scrubs `GIT_CONFIG_NOSYSTEM`), so
//! that adversarial half of S2-S005 stays proven only by the synthetic-stderr
//! classification unit test in `git_topology.rs` plus a recorded bounded
//! limitation; a hard-timeout fixture likewise remains an explicit obligation.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use zain_contracts::{
    LinkedWorktreeState, Observation, OptionalObservation, RepositoryTrustState, VcsKind,
};
use zain_core::git_topology::{
    GitTopologyError, GitVersionEvidence, discover_system_git, observe_git_topology,
    observe_git_topology_with_cancel, qualify_git_executable, validate_worktree_porcelain_z,
};

static TEMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

fn repository_root() -> PathBuf {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest
        .ancestors()
        .find(|candidate| candidate.join("Cargo.lock").is_file() && candidate.join(".git").exists())
        .expect("integration test must run from the WePLD Git checkout")
        .to_path_buf()
}

fn temp_root(label: &str) -> PathBuf {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    root.push(format!(
        "zain-git-topology-{label}-{}-{counter}",
        std::process::id()
    ));
    fs::create_dir_all(&root).expect("temporary qualification root must be creatable");
    root
}

fn read_if_file(path: &Path) -> Option<Vec<u8>> {
    path.is_file()
        .then(|| fs::read(path).expect("qualification snapshot must be readable"))
}

fn git(repo: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .status()
        .expect("spawn git");
    assert!(status.success(), "git {args:?} in {repo:?} must succeed");
}

/// Runs `git` in `repo` and returns trimmed stdout, used as an independent
/// oracle (a second, separate Git invocation) for exact-path assertions,
/// rather than trusting the adapter under test to grade its own output.
fn git_output(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} in {repo:?} must succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .expect("git output must be UTF-8 in this fixture")
        .trim()
        .to_owned()
}

fn init_committed_repo(label: &str) -> PathBuf {
    let repo = temp_root(label);
    git(&repo, &["init", "--quiet"]);
    git(
        &repo,
        &[
            "-c",
            "user.email=zain-test@example.test",
            "-c",
            "user.name=zain-test",
            "commit",
            "--allow-empty",
            "--quiet",
            "-m",
            "init",
        ],
    );
    repo
}

#[test]
fn current_checkout_is_observed_through_the_closed_read_only_adapter() {
    let root = repository_root();
    let evidence_root = temp_root("evidence");
    let cargo_lock_before = fs::read(root.join("Cargo.lock")).expect("Cargo.lock must be readable");
    let index_before = read_if_file(&root.join(".git").join("index"));

    let git = discover_system_git(&root, &evidence_root).expect("system Git must qualify on CI");
    assert!(git.lexical_path().is_absolute());
    assert!(git.resolved_path().is_absolute());
    assert!(git.file_len() > 0);
    assert_eq!(
        git.version_evidence(),
        GitVersionEvidence::NotObservedUnderCurrentAuthority
    );

    let topology =
        observe_git_topology(&git, &root).expect("current checkout topology must resolve");
    assert_eq!(topology.vcs_kind, VcsKind::Git);
    assert_eq!(topology.trust_state, RepositoryTrustState::Trusted);
    assert!(matches!(
        topology.worktree_root,
        Observation::Available { .. }
    ));
    assert!(matches!(
        topology.absolute_git_dir,
        Observation::Available { .. }
    ));
    assert!(matches!(
        topology.git_common_dir,
        Observation::Available { .. }
    ));
    assert_eq!(topology.is_bare, Observation::Available { value: false });
    assert_eq!(
        topology.is_inside_worktree,
        Observation::Available { value: true }
    );
    assert_eq!(topology.linked_worktree_state, LinkedWorktreeState::Known);

    assert_eq!(
        fs::read(root.join("Cargo.lock")).expect("Cargo.lock must remain readable"),
        cargo_lock_before,
        "topology observation must not mutate tracked project bytes"
    );
    assert_eq!(
        read_if_file(&root.join(".git").join("index")),
        index_before,
        "topology observation must not mutate the Git index"
    );
}

#[test]
fn project_local_git_candidate_is_rejected_without_fallback() {
    let project = temp_root("spoof-project");
    let evidence = temp_root("spoof-evidence");
    let executable = project.join(if cfg!(windows) { "git.exe" } else { "git" });
    fs::write(&executable, b"not a real git executable\n")
        .expect("fake executable must be writable");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mut permissions = fs::metadata(&executable)
            .expect("fake executable metadata")
            .permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&executable, permissions).expect("fake executable mode");
    }

    assert_eq!(
        qualify_git_executable(&executable, &project, &evidence),
        Err(GitTopologyError::ExecutableInsideOpenedProject)
    );
}

#[test]
fn cancellation_terminates_the_spawned_git_and_returns_a_stable_error() {
    let root = repository_root();
    let evidence_root = temp_root("cancel-evidence");
    let git = discover_system_git(&root, &evidence_root).expect("system Git must qualify on CI");

    let result = observe_git_topology_with_cancel(&git, &root, &|| true);
    assert_eq!(result, Err(GitTopologyError::GitCancelled));
}

#[test]
fn a_relative_locator_is_rejected_before_any_git_process_starts() {
    let root = repository_root();
    let evidence_root = temp_root("relative-locator-evidence");
    let git = discover_system_git(&root, &evidence_root).expect("system Git must qualify on CI");

    // `.` would otherwise resolve from the Git executable directory, not the
    // caller working directory, because the child current directory is pinned.
    assert_eq!(
        observe_git_topology(&git, Path::new(".")),
        Err(GitTopologyError::NonAbsoluteLocator)
    );
    assert_eq!(
        observe_git_topology_with_cancel(&git, Path::new("relative/sub"), &|| false),
        Err(GitTopologyError::NonAbsoluteLocator)
    );
}

#[test]
fn worktree_porcelain_z_accepts_sha1_and_sha256_object_ids() {
    #[cfg(windows)]
    let root = b"C:\\repo".as_slice();
    #[cfg(not(windows))]
    let root = b"/repo".as_slice();

    let mut sha1 = Vec::new();
    sha1.extend_from_slice(b"worktree ");
    sha1.extend_from_slice(root);
    sha1.extend_from_slice(b"\0HEAD 0123456789012345678901234567890123456789\0detached\0\0");
    assert_eq!(validate_worktree_porcelain_z(&sha1), Ok(1));

    let mut sha256 = Vec::new();
    sha256.extend_from_slice(b"worktree ");
    sha256.extend_from_slice(root);
    sha256.extend_from_slice(
        b"\0HEAD 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\0branch refs/heads/main\0\0",
    );
    assert_eq!(validate_worktree_porcelain_z(&sha256), Ok(1));
}

#[test]
fn malformed_worktree_machine_output_fails_closed() {
    assert!(validate_worktree_porcelain_z(b"").is_err());
    assert!(validate_worktree_porcelain_z(b"worktree relative\0\0").is_err());
    assert!(
        validate_worktree_porcelain_z(b"HEAD 0123456789012345678901234567890123456789\0\0")
            .is_err()
    );
    assert!(validate_worktree_porcelain_z(b"worktree /repo\0HEAD bad\0\0").is_err());
    assert!(
        validate_worktree_porcelain_z(b"worktree /repo\0detached\0\0worktree /repo\0detached\0\0")
            .is_err(),
        "a worktree path repeated across records is malformed"
    );
}

/// S2-I006 adversarial fixture: a real linked worktree, not the current
/// checkout. Proves `worktree_root` (the linked worktree) is distinct from
/// `git_common_dir` (still the main repository's shared `.git`), and that
/// `absolute_git_dir` (this worktree's own private gitdir under
/// `.git/worktrees/<name>`) differs from `git_common_dir` too.
#[test]
fn linked_worktree_observes_distinct_root_and_shared_common_dir() {
    let evidence_root = temp_root("evidence");
    let main_repo = init_committed_repo("main-repo");

    let worktrees_parent = temp_root("linked-worktree-parent");
    let linked_worktree = worktrees_parent.join("linked");
    git(
        &main_repo,
        &[
            "worktree",
            "add",
            "--quiet",
            linked_worktree
                .to_str()
                .expect("temp worktree path must be valid UTF-8"),
            "-b",
            "feature",
        ],
    );

    let git_exe =
        discover_system_git(&linked_worktree, &evidence_root).expect("system Git must qualify");
    let topology = observe_git_topology(&git_exe, &linked_worktree)
        .expect("linked worktree topology must resolve");

    assert_eq!(topology.trust_state, RepositoryTrustState::Trusted);
    assert_eq!(topology.is_bare, Observation::Available { value: false });
    assert_eq!(topology.linked_worktree_state, LinkedWorktreeState::Known);

    let worktree_root = match &topology.worktree_root {
        Observation::Available { value } => value.safe_display().as_str().to_owned(),
        other => panic!("expected an available worktree_root, got {other:?}"),
    };
    let common_dir = match &topology.git_common_dir {
        Observation::Available { value } => value.safe_display().as_str().to_owned(),
        other => panic!("expected an available git_common_dir, got {other:?}"),
    };
    let own_git_dir = match &topology.absolute_git_dir {
        Observation::Available { value } => value.safe_display().as_str().to_owned(),
        other => panic!("expected an available absolute_git_dir, got {other:?}"),
    };

    // Independent ground truth: a second, separate `git` invocation from
    // inside the linked worktree, not the adapter under test grading its
    // own output. Exact canonicalized-path equality, not substring matching.
    let expected_own_git_dir = PathBuf::from(git_output(
        &linked_worktree,
        &["rev-parse", "--absolute-git-dir"],
    ));
    let expected_common_dir_raw = git_output(&linked_worktree, &["rev-parse", "--git-common-dir"]);
    let expected_common_dir = if Path::new(&expected_common_dir_raw).is_absolute() {
        PathBuf::from(expected_common_dir_raw)
    } else {
        PathBuf::from(&expected_own_git_dir)
            .parent()
            .expect("absolute-git-dir must have a parent")
            .join(&expected_common_dir_raw)
    };

    assert_eq!(
        PathBuf::from(&worktree_root)
            .canonicalize()
            .expect("observed worktree_root must canonicalize"),
        linked_worktree
            .canonicalize()
            .expect("the linked worktree path must canonicalize"),
        "worktree_root must be exactly the linked worktree, not the main checkout: {worktree_root}"
    );
    assert_eq!(
        PathBuf::from(&common_dir)
            .canonicalize()
            .expect("observed git_common_dir must canonicalize"),
        main_repo
            .join(".git")
            .canonicalize()
            .expect("the main repository .git directory must canonicalize"),
        "git_common_dir must be exactly the main repository's shared .git: {common_dir}"
    );
    assert_eq!(
        PathBuf::from(&common_dir)
            .canonicalize()
            .expect("observed git_common_dir must canonicalize"),
        expected_common_dir
            .canonicalize()
            .expect("git rev-parse --git-common-dir must canonicalize"),
        "git_common_dir must match git's own --git-common-dir for the linked worktree"
    );
    assert_eq!(
        PathBuf::from(&own_git_dir)
            .canonicalize()
            .expect("observed absolute_git_dir must canonicalize"),
        expected_own_git_dir
            .canonicalize()
            .expect("git rev-parse --absolute-git-dir must canonicalize"),
        "absolute_git_dir must match git's own --absolute-git-dir for the linked worktree"
    );
    assert_ne!(
        own_git_dir, common_dir,
        "a linked worktree's own gitdir must differ from the shared common dir"
    );
}

/// S2-I007 adversarial fixture: a real submodule, not a synthetic value.
/// Proves `superproject_worktree` is populated with the superproject's root
/// when the observation locator is the submodule's own worktree.
#[test]
fn submodule_worktree_observes_its_superproject() {
    let evidence_root = temp_root("evidence");
    let submodule_source = init_committed_repo("submodule-source");
    let superproject = init_committed_repo("superproject");

    git(
        &superproject,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "--quiet",
            "add",
            submodule_source
                .to_str()
                .expect("temp submodule source path must be valid UTF-8"),
            "sub",
        ],
    );

    let submodule_worktree = superproject.join("sub");
    let git_exe =
        discover_system_git(&submodule_worktree, &evidence_root).expect("system Git must qualify");
    let topology = observe_git_topology(&git_exe, &submodule_worktree)
        .expect("submodule topology must resolve");

    // Independent ground truth: git's own dedicated command for exactly this
    // relationship, run separately from the adapter under test.
    let expected_superproject_root = PathBuf::from(git_output(
        &submodule_worktree,
        &["rev-parse", "--show-superproject-working-tree"],
    ));
    assert!(
        !expected_superproject_root.as_os_str().is_empty(),
        "git rev-parse --show-superproject-working-tree must report the superproject from inside the submodule"
    );

    match &topology.superproject_worktree {
        OptionalObservation::Value { value } => {
            let superproject_root = value.safe_display().as_str().to_owned();
            assert_eq!(
                PathBuf::from(&superproject_root)
                    .canonicalize()
                    .expect("observed superproject_worktree must canonicalize"),
                superproject
                    .canonicalize()
                    .expect("the superproject path must canonicalize"),
                "superproject_worktree must be exactly the superproject root: {superproject_root}"
            );
            assert_eq!(
                PathBuf::from(&superproject_root)
                    .canonicalize()
                    .expect("observed superproject_worktree must canonicalize"),
                expected_superproject_root
                    .canonicalize()
                    .expect("git rev-parse --show-superproject-working-tree must canonicalize"),
                "superproject_worktree must match git's own --show-superproject-working-tree"
            );
        }
        other => panic!(
            "expected superproject_worktree to be populated from inside a submodule, got {other:?}"
        ),
    }
}

/// Snapshot of the process-global Git `safe.directory` entries, tolerating the
/// "key not set" exit code so the before/after comparison works whether or not
/// any entry exists.
fn global_safe_directory_entries() -> String {
    let out = Command::new("git")
        .args(["config", "--global", "--get-all", "safe.directory"])
        .output()
        .expect("spawn git config");
    assert!(
        out.status.success() || out.status.code() == Some(1),
        "unexpected git config failure: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("git config output must be UTF-8")
}

/// S2-S005 (no-auto-bypass half): observing repository topology must never add
/// or widen a Git `safe.directory` trust entry. The adapter reads native trust
/// state; it does not remediate it.
///
/// The adversarial half of S2-S005 -- a real ownership-based "dubious ownership"
/// refusal surfacing as `RepositoryTrustState::RefusedByGit` -- is proven by the
/// synthetic-stderr classification unit test in `git_topology.rs`. It is not
/// exercisable end to end on GitHub-hosted runners, whose `/etc/gitconfig` sets
/// `safe.directory = *` (so no ownership mismatch is ever dubious) and where the
/// adapter deliberately scrubs `GIT_CONFIG_NOSYSTEM`. That real end-to-end
/// oracle is a recorded bounded limitation carried to a slice with
/// containerized / self-hosted CI.
#[test]
fn observing_topology_never_writes_safe_directory() {
    let repo = init_committed_repo("safe-directory-nonmutation");
    let evidence = temp_root("safe-directory-nonmutation-evidence");

    let before = global_safe_directory_entries();

    let git = discover_system_git(&repo, &evidence).expect("system Git must qualify on CI");
    let topology = observe_git_topology(&git, &repo).expect("topology must resolve");
    assert_eq!(topology.vcs_kind, VcsKind::Git);

    assert_eq!(
        global_safe_directory_entries(),
        before,
        "observing topology must not add or widen safe.directory"
    );
}

/// S2-S006/S2-S007: a hostile repository plants an executable script under
/// every hook name `git` recognizes that could plausibly relate to a
/// checkout, commit, push, rewrite, or reference update, each of which
/// creates a marker file if it ever runs. Read-only topology observation
/// (`observe_git_topology`, which issues only `rev-parse` and `worktree list
/// --porcelain -z`) must trigger none of them: Git's own design never routes
/// a plumbing read command through any hook, and this fixture proves that
/// rather than assuming it -- it would catch a future accidental widening of
/// the adapter's argv toward a hook-triggering porcelain command. `#[cfg(unix)]`
/// because it relies on the executable permission bit to make the hook
/// scripts real, runnable programs; executed natively on ubuntu-latest +
/// macos-latest (`secondary-platform`).
#[cfg(unix)]
#[test]
fn topology_observation_never_triggers_a_repository_hook() {
    use std::os::unix::fs::PermissionsExt as _;

    let repo = init_committed_repo("hostile-hooks");
    let evidence = temp_root("hostile-hooks-evidence");
    let markers = temp_root("hostile-hooks-markers");

    // Pin `core.hooksPath` to the standard `.git/hooks` location explicitly,
    // repo-locally. Without this, an inherited global/system `core.hooksPath`
    // pointing elsewhere would make Git consult a directory this fixture
    // never populates, and the absence of marker files would prove nothing
    // about hook isolation -- it would just mean the planted hooks were never
    // in Git's search path to begin with.
    git(
        &repo,
        &["config", "--local", "core.hooksPath", ".git/hooks"],
    );

    const HOOK_NAMES: &[&str] = &[
        "pre-commit",
        "post-commit",
        "post-checkout",
        "post-merge",
        "pre-push",
        "pre-rebase",
        "post-rewrite",
        "reference-transaction",
        "pre-auto-gc",
        "post-index-change",
        "post-applypatch",
        "fsmonitor-watchman",
    ];

    let hooks_dir = repo.join(".git").join("hooks");
    for name in HOOK_NAMES {
        let marker = markers.join(name);
        let script = format!("#!/bin/sh\ntouch '{}'\nexit 0\n", marker.display());
        let path = hooks_dir.join(name);
        fs::write(&path, script).expect("write hostile hook script");
        let mut permissions = fs::metadata(&path)
            .expect("hostile hook metadata")
            .permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&path, permissions).expect("hostile hook mode");
    }

    let git_exe = discover_system_git(&repo, &evidence).expect("system Git must qualify on CI");
    let topology = observe_git_topology(&git_exe, &repo).expect("topology must still resolve");
    assert_eq!(topology.vcs_kind, VcsKind::Git);

    for name in HOOK_NAMES {
        let marker = markers.join(name);
        assert!(
            !marker.exists(),
            "hook `{name}` must never fire during read-only topology observation"
        );
    }
}

/// S2-S006: a hand-crafted malicious `.git` *gitfile* (the one-line
/// `gitdir: <path>` pointer, not a real `.git` directory) whose target is
/// bogus, malformed, empty, or a real non-Git directory. The adapter
/// delegates repository resolution to the qualified system Git (`rev-parse
/// -C <locator>`); a hostile pointer must yield a bounded, typed
/// `GitTopologyError` from the closed failure-classification set — never an
/// `Ok` topology, never an uncaught panic, and never any action on the
/// pointer in the adapter's own logic. `#[cfg(unix)]` for the fixture's path
/// handling; executed natively on ubuntu-latest + macos-latest.
#[cfg(unix)]
#[test]
fn a_malicious_git_gitfile_pointer_yields_a_bounded_typed_error() {
    let evidence = temp_root("malicious-gitfile-evidence");

    for label in [
        "nonexistent-target",
        "real-non-git-target",
        "garbage-not-a-gitfile",
        "empty",
    ] {
        let dir = temp_root(&format!("malicious-gitfile-{label}"));
        let gitfile_body = match label {
            "nonexistent-target" => {
                "gitdir: /zain/definitely/not/a/real/git/directory\n".to_owned()
            }
            "real-non-git-target" => {
                let decoy = dir.join("decoy-not-a-git-dir");
                fs::create_dir_all(&decoy).expect("decoy directory must be creatable");
                format!("gitdir: {}\n", decoy.display())
            }
            "garbage-not-a-gitfile" => "this is not a gitfile at all\n".to_owned(),
            "empty" => String::new(),
            other => unreachable!("unhandled case {other}"),
        };
        fs::write(dir.join(".git"), gitfile_body).expect("hostile .git gitfile must be writable");

        let git_exe = discover_system_git(&dir, &evidence).expect("system Git must qualify on CI");
        match observe_git_topology(&git_exe, &dir) {
            Err(
                GitTopologyError::NotGitRepository
                | GitTopologyError::GitProcessFailed { .. }
                | GitTopologyError::UntrustedRepositoryRefusedByGit,
            ) => {}
            other => panic!(
                "malicious .git gitfile case `{label}` must yield a bounded typed error, got {other:?}"
            ),
        }
    }
}

/// acceptance.md section C "bare repository is explicit": a real `git init
/// --bare` repository is observed with `is_bare` available and true, checked
/// against an independent `git rev-parse --is-bare-repository` oracle.
#[test]
fn bare_repository_is_observed_as_explicitly_bare() {
    let repo = temp_root("bare");
    git(&repo, &["init", "--bare", "--quiet"]);
    let evidence = temp_root("bare-evidence");

    let git_exe = discover_system_git(&repo, &evidence).expect("system Git must qualify on CI");
    let topology = observe_git_topology(&git_exe, &repo).expect("bare repo topology must resolve");

    assert_eq!(topology.vcs_kind, VcsKind::Git);
    assert_eq!(topology.trust_state, RepositoryTrustState::Trusted);
    assert_eq!(
        topology.is_bare,
        Observation::Available { value: true },
        "a bare repository must be observed as explicitly bare"
    );
    assert_eq!(
        git_output(&repo, &["rev-parse", "--is-bare-repository"]),
        "true",
        "independent oracle must agree the fixture repo is bare"
    );
}

/// S2-S006: a `.git` that IS a real directory (not a gitfile pointer) but is
/// structurally broken. Each case is passed to the qualified system Git
/// adapter via `discover_system_git` + `observe_git_topology`, which delegate
/// repository resolution to `git rev-parse`; a malformed `.git` directory must
/// yield a bounded, typed `GitTopologyError` from the closed
/// failure-classification set -- never an `Ok` topology, never an uncaught
/// panic. This complements the already-covered malicious-gitfile
/// (`a_malicious_git_gitfile_pointer_yields_a_bounded_typed_error`), malformed
/// machine-output (`malformed_worktree_machine_output_fails_closed`), and
/// hook-execution (`topology_observation_never_triggers_a_repository_hook`)
/// angles of S2-S006. `#[cfg(unix)]`; executed natively on ubuntu-latest +
/// macos-latest.
#[cfg(unix)]
#[test]
fn a_malformed_git_directory_yields_a_bounded_typed_error() {
    // Unlike a bogus gitfile *pointer* (which Git tries to resolve to a
    // specific bad location and fails on unambiguously), some malformed
    // `.git` *directory* shapes are not enough for Git to conclude the
    // current directory holds a repository at all -- it can instead keep
    // walking upward looking for a real one. `temp_root` nests under
    // `CARGO_TARGET_TMPDIR`, which sits inside this very checkout, so that
    // walk can silently succeed against the real `zain` repository above
    // it. Root this fixture under the OS temp directory instead (the same
    // isolation `cli_v1.rs`'s integration fixtures use) so there is no real
    // repository anywhere above it to find, and the assertion holds
    // regardless of exactly how far Git's own discovery walks.
    fn isolated_root(label: &str) -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut root = std::env::temp_dir();
        root.push(format!(
            "zain-s2-s006-gitdir-{label}-{}-{n}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("isolated fixture root must be creatable");
        root
    }

    let evidence = isolated_root("evidence");

    for label in [
        "empty-git-dir",
        "head-only-garbage",
        "missing-head",
        "unparseable-config",
    ] {
        let dir = isolated_root(label);
        let git_dir = dir.join(".git");
        fs::create_dir_all(&git_dir).expect("the .git directory must be creatable");

        match label {
            "empty-git-dir" => {}
            "head-only-garbage" => {
                fs::write(git_dir.join("HEAD"), "not a ref, not a sha, just noise\n")
                    .expect("HEAD must be writable");
            }
            "missing-head" => {
                fs::create_dir_all(git_dir.join("objects")).expect("objects/ creatable");
                fs::create_dir_all(git_dir.join("refs")).expect("refs/ creatable");
            }
            "unparseable-config" => {
                fs::write(git_dir.join("HEAD"), "ref: refs/heads/main\n").expect("HEAD writable");
                fs::create_dir_all(git_dir.join("objects")).expect("objects/ creatable");
                fs::create_dir_all(git_dir.join("refs")).expect("refs/ creatable");
                fs::write(git_dir.join("config"), "[[[ this is not valid git config\n")
                    .expect("config writable");
            }
            other => unreachable!("unhandled case {other}"),
        }

        let git_exe = discover_system_git(&dir, &evidence).expect("system Git must qualify on CI");
        match observe_git_topology(&git_exe, &dir) {
            Err(
                GitTopologyError::NotGitRepository
                | GitTopologyError::GitProcessFailed { .. }
                | GitTopologyError::UntrustedRepositoryRefusedByGit,
            ) => {}
            Ok(topology) => panic!(
                "malformed .git directory case `{label}` must not resolve to an Ok topology, got {topology:?}"
            ),
            Err(other) => panic!(
                "malformed .git directory case `{label}` must yield a bounded typed error from the closed set, got {other:?}"
            ),
        }
    }
}
