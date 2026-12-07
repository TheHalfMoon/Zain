//! Ignored optimized CPU/allocation probe. Run on Linux with:
//! cargo test -p zain-session-types --release tokenization_probe -- --ignored --nocapture
#![cfg_attr(not(target_os = "linux"), allow(unused_imports, dead_code))]
use super::*;
use std::hint::black_box;
use std::time::Instant;

fn optimized(text: &str) -> Vec<String> {
    tokenize_prelowercased_session_search_text(&text.to_lowercase())
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "optimized CPU/allocation probe"]
#[allow(clippy::assertions_on_constants)]
fn tokenization_probe() {
    assert!(!cfg!(debug_assertions), "run --release");
    let cases = [
        ("small-ascii", "Find alpha ALPHA and beta 42".to_owned()),
        (
            "small-unicode",
            "ΟΣ ΟΣΑ İSTANBUL É e\u{301} Straße".to_owned(),
        ),
        (
            "many-tokens",
            (0..2000).map(|i| format!("Token{i} ")).collect(),
        ),
        (
            "large-ascii",
            "THE alpha ALPHA beta 123 gamma delta ".repeat(4000),
        ),
        (
            "large-unicode",
            "ΟΣ ΟΣΑ İSTANBUL É e\u{301} Straße 中文 ".repeat(4000),
        ),
    ];
    for (name, text) in cases {
        assert_eq!(legacy(&text), optimized(&text));
        let iterations = (500_000 / text.len().max(1)).clamp(8, 5000);
        let mut samples = [Vec::new(), Vec::new()];
        for round in 0..15 {
            for slot in 0..2 {
                let index = (round + slot) % 2;
                let f = [legacy as fn(&str) -> Vec<String>, optimized][index];
                let start = Instant::now();
                for _ in 0..iterations {
                    black_box(f(black_box(&text)));
                }
                samples[index].push(start.elapsed().as_nanos() / iterations as u128);
            }
        }
        for times in &mut samples {
            times.sort_unstable();
        }
        println!(
            "{name}: median wall ns legacy={} optimized={} ratio={:.3}",
            samples[0][7],
            samples[1][7],
            samples[1][7] as f64 / samples[0][7] as f64,
        );
    }
}
