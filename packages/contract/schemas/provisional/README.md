# Provisional schemas

Written by hand from the Rust types in `mantra` at `20d2a97e`
(`crates/mantra-tui/src/agent.rs`, `crates/mantra-tui/src/diagnostic.rs`), because MANTRA does not
yet publish these three under `schemas/` (#335 Stage 0). A test holds them against requests the
pinned `mantra-ui` actually writes. When MANTRA publishes the generated schemas, these files are
replaced by them and this directory goes away.
