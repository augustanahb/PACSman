//! Tries every configured server: searches, then loads the first study found. For simulated PACS systems.
//! `pacs [patient]`

use std::{sync::atomic::Ordering, time::{Duration, Instant}};

use pacsman_native::pacs::{self, Filters, Retrieval, Settings};

fn main() {
    let settings = Settings::load().expect("PACS settings");
    let filters = Filters { patient: std::env::args().nth(1).unwrap_or_default(), ..Filters::default() };
    for server in &settings.servers {
        let found = match pacs::search(&settings, server, &filters) {
            Ok(found) => found,
            Err(error) => {
                println!("{}: {error}", server.name);
                continue;
            }
        };
        println!("{}: {} studies", server.name, found.len());
        let Some(study) = found.into_iter().next() else { continue };
        let started = Instant::now();
        let retrieval = Retrieval::start(settings.clone(), server.clone(), study, || {}).expect("a folder");
        let outcome = loop {
            if let Some(outcome) = retrieval.outcome() {
                break outcome;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        println!("  {} images of {} in {:.2} s: {outcome:?}", retrieval.items().len(), retrieval.expected.load(Ordering::Relaxed), started.elapsed().as_secs_f64());
    }
    pacs::remove_own();
}
