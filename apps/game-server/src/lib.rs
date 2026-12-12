//! Process configuration; no simulation or persistence side effects.
pub mod config;

pub async fn replicate_region_ticks(
    replicator: std::sync::Arc<networking::RegionReplicator>,
    mut output: tokio::sync::mpsc::Receiver<simulation_core::engine::TickOutput>,
) {
    while let Some(tick) = output.recv().await {
        replicator.broadcast_tick(
            tick.tick,
            &networking::gateway::project_entities(&tick.replication),
        );
    }
}
