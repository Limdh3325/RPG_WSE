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

/// Evaluates a DB lease renewal outcome and fences the local region worker if the lease
/// epoch changed, fencing failed, or the lease TTL elapsed without a successful renewal.
/// Returns `true` if the lease remains valid and renewal should continue, `false` if fenced.
pub fn evaluate_lease_renewal(
    handle: &simulation_core::worker::RegionHandle,
    expected_epoch: u64,
    lease_ttl_secs: u64,
    last_renewed_at: &mut std::time::Instant,
    outcome: Result<i64, persistence::PersistenceError>,
) -> bool {
    match outcome {
        Ok(renewed_epoch) if renewed_epoch as u64 == expected_epoch => {
            *last_renewed_at = std::time::Instant::now();
            true
        }
        Ok(renewed_epoch) => {
            tracing::error!(
                region_id = %handle.region_id.0,
                expected_epoch,
                renewed_epoch,
                "region lease epoch changed; fencing local worker"
            );
            handle.fence();
            false
        }
        Err(persistence::PersistenceError::LeaseFencingFailed { .. }) => {
            tracing::error!(
                region_id = %handle.region_id.0,
                expected_epoch,
                "region lease fencing failed; fencing local worker"
            );
            handle.fence();
            false
        }
        Err(err) => {
            if last_renewed_at.elapsed() >= std::time::Duration::from_secs(lease_ttl_secs.max(1)) {
                tracing::error!(
                    region_id = %handle.region_id.0,
                    expected_epoch,
                    error = %err,
                    "region lease TTL expired without renewal; fencing local worker"
                );
                handle.fence();
                false
            } else {
                tracing::warn!(
                    region_id = %handle.region_id.0,
                    expected_epoch,
                    error = %err,
                    "transient lease renewal failure; will retry before TTL expiry"
                );
                true
            }
        }
    }
}
