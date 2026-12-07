#![cfg_attr(not(target_os = "linux"), allow(unused_imports, dead_code))]
//! Exact legacy oracle plus an isolated single-allocator optimized Linux probe.
use zain_session_types::*;
mod legacy {
    use super::*;
    include!("search_traversal_legacy.inc");
}
use std::hint::black_box;
#[cfg(target_os = "linux")]
mod alloc_counter {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;
    #[derive(Clone, Copy, Default)]
    pub struct Counts {
        pub calls: u64,
        pub bytes: u64,
    }
    pub struct CountingAllocator;
    thread_local! {
        static THREAD: Cell<Option<Counts>> = const { Cell::new(None) };
    }
    // SAFETY: Every method forwards directly to `System` and only updates a const TLS `Copy` cell.
    unsafe impl GlobalAlloc for CountingAllocator {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            // SAFETY: Caller upholds `GlobalAlloc::alloc` contract.
            let ptr = unsafe { System.alloc(layout) };
            if !ptr.is_null() {
                let _ = THREAD.try_with(|cell| {
                    if let Some(c) = cell.get() {
                        cell.set(Some(Counts {
                            calls: c.calls + 1,
                            bytes: c.bytes + layout.size() as u64,
                        }));
                    }
                });
            }
            ptr
        }
        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            // SAFETY: Caller upholds `GlobalAlloc::dealloc` contract.
            unsafe { System.dealloc(ptr, layout) }
        }
    }
    pub fn count_thread<R>(f: impl FnOnce() -> R) -> (R, Counts) {
        let prev = THREAD.with(|cell| cell.replace(Some(Counts::default())));
        let out = f();
        let counts = THREAD.with(|cell| cell.replace(prev)).unwrap_or_default();
        (out, counts)
    }
}
#[cfg(target_os = "linux")]
#[global_allocator]
static ALLOCATOR: alloc_counter::CountingAllocator = alloc_counter::CountingAllocator;
fn compare(text: &str, q: &SessionSearchQueryProfile) {
    let a = legacy::score_session_search_text_match(text, q);
    let b = score_session_search_text_match(text, q);
    match (a, b) {
        (None, None) => (),
        (Some(a), Some(b)) => {
            assert_eq!(a.score.to_bits(), b.score.to_bits());
            assert_eq!(a.snippet, b.snippet);
            assert_eq!(a.matched_terms, b.matched_terms);
            assert_eq!(a.exact_match, b.exact_match);
        }
        _ => panic!("score mismatch {text:?} {q:?}"),
    }
    assert_eq!(
        legacy::normalized_session_search_text_matches(text, q),
        normalized_session_search_text_matches(text, q)
    );
    for bytes in [text.as_bytes(), &[255, b'a', b'A', 0][..]] {
        assert_eq!(
            legacy::session_search_raw_matches_query(bytes, q),
            session_search_raw_matches_query(bytes, q)
        );
    }
}
#[test]
fn exact_legacy_custom_profiles() {
    let terms = [
        vec![],
        vec![""],
        vec!["a", "a", ""],
        vec!["aa", "a", "Σ", "é"],
        vec!["absent", "alpha", "β"],
    ];
    for text in [
        "",
        "aaaa",
        "ALPHA alpha β",
        "ΟΣ Σ é İ i\u{307}",
        "\0alpha\nβ",
        "a",
    ] {
        for normalized in ["", "a", "alpha", "Σ", "absent"] {
            for terms in &terms {
                for min in 0..=terms.len() + 1 {
                    compare(
                        text,
                        &SessionSearchQueryProfile {
                            normalized: normalized.into(),
                            terms: terms.iter().map(|s| s.to_string()).collect(),
                            min_term_matches: min,
                        },
                    );
                }
            }
        }
    }
}
#[cfg(target_os = "linux")]
fn cpu() -> u128 {
    #[repr(C)]
    struct Timespec {
        sec: std::os::raw::c_long,
        nsec: std::os::raw::c_long,
    }
    unsafe extern "C" {
        fn clock_gettime(clock: i32, time: *mut Timespec) -> i32;
    }
    let mut time = Timespec { sec: 0, nsec: 0 };
    // SAFETY: `clock_gettime` writes one valid `Timespec` matching Linux C layout.
    assert_eq!(unsafe { clock_gettime(3, &mut time) }, 0);
    time.sec as u128 * 1_000_000_000 + time.nsec as u128
}
#[test]
#[ignore = "optimized alternating Linux thread CPU probe"]
#[cfg(target_os = "linux")]
#[allow(clippy::assertions_on_constants)]
fn search_traversal_probe() {
    assert!(!cfg!(debug_assertions));
    let cases = [
        ("single-hit", "7".into(), "7"),
        ("single-no-hit", "y".into(), "7"),
        ("overlapping", "aaaaaaa".into(), "aa aaa"),
        ("exact", "alpha beta".into(), "alpha beta"),
        ("term-only", "beta something alpha".into(), "alpha beta"),
        ("no-hits", "nothing relevant".into(), "alpha beta"),
        (
            "many-terms",
            "alpha beta gamma".into(),
            "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda",
        ),
        (
            "large-ascii-early",
            format!("alpha beta {}", "padding ".repeat(16000)),
            "alpha beta gamma",
        ),
        (
            "large-ascii-late",
            format!("{}alpha beta", "padding ".repeat(16000)),
            "alpha beta gamma",
        ),
        (
            "large-ascii-no-hits",
            "padding ".repeat(16000),
            "alpha beta gamma",
        ),
        (
            "large-unicode-early",
            format!("alpha βeta {}", "ΟΣ İ é 中文 ".repeat(10000)),
            "alpha βeta gamma",
        ),
        (
            "large-unicode",
            format!("{}alpha βeta", "ΟΣ İ é 中文 ".repeat(10000)),
            "alpha βeta gamma",
        ),
        (
            "repeated-hits",
            "alpha beta gamma ".repeat(8000),
            "alpha gamma",
        ),
    ];
    for (name, text, query) in cases {
        let q = SessionSearchQueryProfile::new(query);
        compare(&text, &q);
        for kind in 0..3 {
            let run = |new: bool| match (kind, new) {
                (0, false) => {
                    black_box(legacy::score_session_search_text_match(
                        black_box(&text),
                        black_box(&q),
                    ));
                }
                (0, true) => {
                    black_box(score_session_search_text_match(
                        black_box(&text),
                        black_box(&q),
                    ));
                }
                (1, false) => {
                    black_box(legacy::normalized_session_search_text_matches(
                        black_box(&text),
                        black_box(&q),
                    ));
                }
                (1, true) => {
                    black_box(normalized_session_search_text_matches(
                        black_box(&text),
                        black_box(&q),
                    ));
                }
                (2, false) => {
                    black_box(legacy::session_search_raw_matches_query(
                        black_box(text.as_bytes()),
                        black_box(&q),
                    ));
                }
                (2, true) => {
                    black_box(session_search_raw_matches_query(
                        black_box(text.as_bytes()),
                        black_box(&q),
                    ));
                }
                _ => unreachable!(),
            };
            let mut allocs = Vec::new();
            for new in [false, true] {
                let (_, c) = alloc_counter::count_thread(|| run(new));
                allocs.push((c.calls as usize, c.bytes as usize));
            }
            assert!(allocs[1].0 <= allocs[0].0 && allocs[1].1 <= allocs[0].1);
            let n = (2_000_000 / text.len().max(1)).clamp(16, 20000);
            let mut samples = [Vec::new(), Vec::new()];
            for round in 0..21 {
                for slot in 0..2 {
                    let i = (round + slot) % 2;
                    let start = cpu();
                    for _ in 0..n {
                        run(i == 1);
                    }
                    samples[i].push((cpu() - start) / n as u128);
                }
            }
            for s in &mut samples {
                s.sort_unstable();
            }
            println!(
                "{name} kind={kind} legacy={} new={} ratio={:.3} alloc={:?}->{:?}",
                samples[0][10],
                samples[1][10],
                samples[1][10] as f64 / samples[0][10] as f64,
                allocs[0],
                allocs[1]
            );
        }
    }
}
