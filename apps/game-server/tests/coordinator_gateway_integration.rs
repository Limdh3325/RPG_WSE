use futures_util::{SinkExt, StreamExt};
use game_domain::id::{RegionId, SessionId};
use networking::gateway::{GatewayState, create_gateway_router};
use shared_protocol::{ClientMessage, ServerMessage, WireCommandPayload, WireCommandStatus};
use simulation_core::coordinator::RegionCoordinator;
use simulation_systems::economy::SettlementEconomy;
use simulation_systems::faction::FactionManager;
use simulation_systems::integrated_hooks::IntegratedSimulationHooks;
use simulation_systems::rule_dsl::DynamicRuleRegistry;
use simulation_systems::scheduler::NpcScheduler;
use simulation_systems::system::NpcAiSystem;
use sqlx::types::Uuid;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::protocol::Message;

#[tokio::test]
async fn test_game_server_coordinator_and_websocket_command_routing() {
    let coordinator = Arc::new(RegionCoordinator::new());
    let region_id_uuid = Uuid::new_v4();
    let region_id = RegionId(region_id_uuid);
    let epoch = 7;
    let seed = 4242;
    let tick_interval = Duration::from_millis(20);
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(100);

    let hooks = Box::new(IntegratedSimulationHooks::new(
        NpcAiSystem::default(),
        NpcScheduler::default(),
        SettlementEconomy::new_default(1),
        FactionManager::default(),
        DynamicRuleRegistry::default(),
        SessionId::from_u128(seed as u128),
        region_id,
    ));

    let handle = coordinator
        .spawn_region_configured(
            region_id,
            epoch,
            ecs_components::grid::MapGrid::default_64x64(),
            seed,
            Some(event_tx),
            Some(hooks),
            Some(tick_interval),
        )
        .expect("spawn region configured");

    let state = Arc::new(GatewayState::default().with_coordinator(coordinator));
    let replicator = state.get_or_create_replicator(region_id_uuid);
    tokio::spawn(game_server::replicate_region_ticks(replicator, event_rx));

    let app = create_gateway_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });

    // 1. Issue Ticket
    let actor_id = sqlx::types::Uuid::new_v4();
    let (ticket, _) = state.ticket_store.issue_ticket(
        sqlx::types::Uuid::new_v4(),
        actor_id,
        region_id_uuid,
        Duration::from_secs(60),
    );

    // 2. Connect WebSocket
    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let (mut ws, _) = connect_async(&ws_url).await.expect("ws connect failed");

    // 3. Send Auth
    let auth_msg = ClientMessage::Auth { ticket };
    ws.send(Message::Text(
        serde_json::to_string(&auth_msg).unwrap().into(),
    ))
    .await
    .unwrap();

    // 4. Expect AuthOk
    let msg = ws.next().await.unwrap().unwrap();
    if let Message::Text(txt) = msg {
        let s_msg: ServerMessage = serde_json::from_str(&txt).unwrap();
        match s_msg {
            ServerMessage::AuthOk { actor_id: a_id, .. } => {
                assert_eq!(a_id, actor_id);
            }
            other => panic!("expected AuthOk, got: {:?}", other),
        }
    }

    let snapshot = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .expect("authoritative initial snapshot was not sent")
        .unwrap()
        .unwrap();
    let msg: ServerMessage = serde_json::from_str(snapshot.to_text().unwrap()).unwrap();
    match msg {
        ServerMessage::WorldSnapshot { entities, .. } => {
            assert_eq!(entities.iter().filter(|e| e.id == actor_id).count(), 1);
        }
        other => panic!("expected initial snapshot, got {other:?}"),
    }

    let actor_b = Uuid::from_u128(2);
    let account_b = Uuid::from_u128(22);
    let mut b = connect_actor(&state, &ws_url, region_id_uuid, actor_b, account_b).await;
    let snapshot_b = next_world_snapshot(&mut b).await;
    assert!(snapshot_b.iter().any(|e| e.id == actor_id));
    let stationary = snapshot_b.iter().find(|e| e.id == actor_b).unwrap().clone();

    // 5. Send Command to RegionCoordinator via Gateway
    let command_id = sqlx::types::Uuid::new_v4();
    let cmd = ClientMessage::Command {
        command_id,
        actor_id,
        payload: WireCommandPayload::Move {
            target_x: 33,
            target_y: 32,
        },
    };
    ws.send(Message::Text(serde_json::to_string(&cmd).unwrap().into()))
        .await
        .unwrap();

    // 6. Receive CommandStatus Accepted from RegionCoordinator
    let reply = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let frame = ws.next().await.unwrap().unwrap();
            if matches!(
                serde_json::from_str::<ServerMessage>(frame.to_text().unwrap()).unwrap(),
                ServerMessage::CommandStatus { .. }
            ) {
                break frame;
            }
        }
    })
    .await
    .unwrap();
    if let Message::Text(txt) = reply {
        let s_msg: ServerMessage = serde_json::from_str(&txt).unwrap();
        match s_msg {
            ServerMessage::CommandStatus {
                command_id: c_id,
                status,
                reason,
                ..
            } => {
                assert_eq!(c_id, command_id);
                assert_eq!(status, WireCommandStatus::Accepted);
                assert!(reason.is_none());
            }
            other => panic!("expected CommandStatus, got: {:?}", other),
        }
    }

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let snapshot = handle.capture_snapshot().await.unwrap();
            if snapshot
                .entities
                .iter()
                .any(|e| e.id.0 == actor_id && e.position.x_millitile == 33_000)
            {
                break;
            }
        }
    })
    .await
    .expect("accepted command never moved the worker actor");
    observe_position(&mut ws, actor_id, 33, actor_b).await;
    observe_position(&mut b, actor_id, 33, actor_b).await;

    let mut reopened = connect_actor(&state, &ws_url, region_id_uuid, actor_b, account_b).await;
    b.close(None).await.unwrap();
    let snapshot = next_world_snapshot(&mut reopened).await;
    assert!(
        snapshot
            .iter()
            .any(|e| e.id == actor_id && e.x == 33 && e.y == 32)
    );
    assert_eq!(
        snapshot
            .iter()
            .filter(|e| e.id == actor_b)
            .collect::<Vec<_>>(),
        vec![&stationary]
    );

    let next = ClientMessage::Command {
        command_id: Uuid::new_v4(),
        actor_id,
        payload: WireCommandPayload::Move {
            target_x: 34,
            target_y: 32,
        },
    };
    ws.send(Message::Text(serde_json::to_string(&next).unwrap().into()))
        .await
        .unwrap();
    observe_position(&mut reopened, actor_id, 34, actor_b).await;

    let resync = ClientMessage::ResyncRequest {
        reason: "test gap".into(),
        last_seen_revision: 0,
    };
    reopened
        .send(Message::Text(
            serde_json::to_string(&resync).unwrap().into(),
        ))
        .await
        .unwrap();
    let snapshot_id = match recv(&mut reopened).await {
        ServerMessage::WorldSnapshot {
            snapshot_id,
            entities,
            ..
        } => {
            assert!(entities.iter().any(|e| e.id == actor_id && e.x == 34));
            snapshot_id
        }
        other => panic!("expected resync snapshot, got {other:?}"),
    };

    let move_to = |x| {
        let command = ClientMessage::Command {
            command_id: Uuid::new_v4(),
            actor_id,
            payload: WireCommandPayload::Move {
                target_x: x,
                target_y: 32,
            },
        };
        Message::Text(serde_json::to_string(&command).unwrap().into())
    };
    ws.send(move_to(15)).await.unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        let mut initial_delta = true;
        loop {
            match recv(&mut reopened).await {
                ServerMessage::StateDelta {
                    baseline_id,
                    delta_seq,
                    ..
                } => {
                    assert_eq!(baseline_id, snapshot_id);
                    if initial_delta {
                        assert_eq!(delta_seq, 1);
                        initial_delta = false;
                    }
                }
                ServerMessage::EntityLeave { entity_id } => {
                    assert_eq!(entity_id, actor_id);
                    return;
                }
                other => panic!("unexpected AOI frame {other:?}"),
            }
        }
    })
    .await
    .expect("actor did not leave AOI");
    ws.send(move_to(32)).await.unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            if let ServerMessage::EntityEnter { entity } = recv(&mut reopened).await {
                assert_eq!(entity.id, actor_id);
                assert!(entity.x >= 16);
                return;
            }
        }
    })
    .await
    .expect("actor did not reenter AOI");
}

#[tokio::test]
async fn test_gateway_rejects_unknown_region_with_region_unavailable_when_coordinator_active() {
    let coordinator = Arc::new(RegionCoordinator::new());
    let active_region = Uuid::new_v4();
    let missing_region = Uuid::new_v4();

    coordinator
        .spawn_region_configured(
            RegionId(active_region),
            1,
            ecs_components::grid::MapGrid::default_64x64(),
            101,
            None,
            None,
            Some(Duration::from_millis(20)),
        )
        .expect("spawn active region");

    let state = Arc::new(
        GatewayState::default()
            .with_coordinator(coordinator)
            .with_default_settlement_region(active_region),
    );
    let app = create_gateway_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });

    let actor_id = Uuid::new_v4();
    let (ticket, _) = state.ticket_store.issue_ticket(
        Uuid::new_v4(),
        actor_id,
        missing_region,
        Duration::from_secs(60),
    );

    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let (mut ws, _) = connect_async(&ws_url).await.expect("ws connect failed");
    ws.send(Message::Text(
        serde_json::to_string(&ClientMessage::Auth { ticket })
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();

    match recv(&mut ws).await {
        ServerMessage::AuthError { code, .. } => {
            assert_eq!(code, "REGION_UNAVAILABLE");
        }
        other => panic!("expected AuthError(REGION_UNAVAILABLE), got {other:?}"),
    }
}

#[tokio::test]
async fn test_gateway_exposes_recovered_default_settlement_region_and_routes_prologue_transfer() {
    let coordinator = Arc::new(RegionCoordinator::new());
    let recovered_region = Uuid::new_v4();
    assert_ne!(recovered_region, networking::DEFAULT_SETTLEMENT_REGION_ID);

    let (event_tx, event_rx) = tokio::sync::mpsc::channel(100);
    coordinator
        .spawn_region_configured(
            RegionId(recovered_region),
            3,
            ecs_components::grid::MapGrid::default_64x64(),
            777,
            Some(event_tx),
            None,
            Some(Duration::from_millis(20)),
        )
        .expect("spawn recovered region");

    let state = Arc::new(
        GatewayState::default()
            .with_coordinator(coordinator)
            .with_default_settlement_region(recovered_region),
    );
    let replicator = state.get_or_create_replicator(recovered_region);
    tokio::spawn(game_server::replicate_region_ticks(replicator, event_rx));

    let app = create_gateway_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });

    // 1. Verify /api/v1/regions/default returns the recovered region ID
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream
            .write_all(b"GET /api/v1/regions/default HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).await.unwrap();
        assert!(raw.starts_with("HTTP/1.1 200 OK"), "unexpected response: {raw}");
        let body_str = raw.split("\r\n\r\n").nth(1).unwrap_or("");
        let body: serde_json::Value = serde_json::from_str(body_str).unwrap();
        assert_eq!(
            body.get("region_id").and_then(|v| v.as_str()),
            Some(recovered_region.to_string().as_str())
        );
    }

    // 2. Mark actor prologue completed and verify reconnect routes to recovered_region with snapshot
    let actor_id = Uuid::new_v4();
    {
        let mut pm = state.prologue_manager.lock().unwrap();
        let priv_region = Uuid::new_v4();
        pm.start_prologue(actor_id, priv_region, 1000).unwrap();
        use simulation_systems::prologue::PrologueAction;
        pm.advance_step(actor_id, PrologueAction::TalkToNpc { npc_name: "Elder Elda".into() }, 1001).unwrap();
        pm.advance_step(actor_id, PrologueAction::GatherResource { resource_type: "wild_herbs".into(), amount: 3 }, 1002).unwrap();
        pm.advance_step(actor_id, PrologueAction::ReachWaypoint { x: 100, y: 100 }, 1003).unwrap();
        pm.advance_step(actor_id, PrologueAction::DefeatEncounter { target_id: "goblin_scout".into() }, 1004).unwrap();
        pm.advance_step(actor_id, PrologueAction::PackSupplies { supply_id: "frontier_cart_supplies".into() }, 1005).unwrap();
        pm.advance_step(actor_id, PrologueAction::EnterSettlementGate, 1006).unwrap();
        pm.transfer_to_shared_world(actor_id, recovered_region, 1007).unwrap();
    }

    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let mut ws = connect_actor(&state, &ws_url, Uuid::new_v4(), actor_id, Uuid::new_v4()).await;
    let snapshot = next_world_snapshot(&mut ws).await;
    assert!(snapshot.iter().any(|e| e.id == actor_id));
}

#[tokio::test]
async fn test_gateway_rejects_commands_and_connections_when_region_lease_fenced() {
    let coordinator = Arc::new(RegionCoordinator::new());
    let region_id_uuid = Uuid::new_v4();
    let region_id = RegionId(region_id_uuid);
    let epoch = 4u64;
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(64);

    let handle = coordinator
        .spawn_region_configured(
            region_id,
            epoch,
            ecs_components::grid::MapGrid::default_64x64(),
            123,
            Some(event_tx),
            None,
            Some(Duration::from_millis(20)),
        )
        .expect("spawn region");

    let state = Arc::new(
        GatewayState::default()
            .with_coordinator(coordinator)
            .with_default_settlement_region(region_id_uuid),
    );
    let replicator = state.get_or_create_replicator(region_id_uuid);
    tokio::spawn(game_server::replicate_region_ticks(replicator, event_rx));

    let app = create_gateway_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });

    let actor_id = Uuid::new_v4();
    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let mut ws = connect_actor(&state, &ws_url, region_id_uuid, actor_id, Uuid::new_v4()).await;
    let _ = next_world_snapshot(&mut ws).await;

    // Simulate DB lease renewal returning a newer epoch (takeover by another instance)
    let mut last_renewed = std::time::Instant::now();
    let keep_running = game_server::evaluate_lease_renewal(
        &handle,
        epoch,
        10,
        &mut last_renewed,
        Ok((epoch + 1) as i64),
    );
    assert!(!keep_running);
    assert!(handle.is_fenced());

    // Existing session sending a command must receive CommandStatus::Rejected (Epoch mismatch)
    let cmd_id = Uuid::new_v4();
    let cmd = ClientMessage::Command {
        command_id: cmd_id,
        actor_id,
        payload: WireCommandPayload::Move {
            target_x: 33,
            target_y: 32,
        },
    };
    ws.send(Message::Text(serde_json::to_string(&cmd).unwrap().into()))
        .await
        .unwrap();

    let status_msg = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match recv(&mut ws).await {
                ServerMessage::CommandStatus {
                    command_id,
                    status,
                    reason,
                    ..
                } if command_id == cmd_id => return (status, reason),
                _ => {}
            }
        }
    })
    .await
    .expect("expected CommandStatus rejection");
    assert_eq!(status_msg.0, WireCommandStatus::Rejected);
    assert_eq!(status_msg.1.as_deref(), Some("Epoch mismatch"));

    // New connection to fenced region must be rejected with REGION_UNAVAILABLE
    let (ticket2, _) = state.ticket_store.issue_ticket(
        Uuid::new_v4(),
        Uuid::new_v4(),
        region_id_uuid,
        Duration::from_secs(60),
    );
    let (mut ws2, _) = connect_async(&ws_url).await.unwrap();
    ws2.send(Message::Text(
        serde_json::to_string(&ClientMessage::Auth { ticket: ticket2 })
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();
    match recv(&mut ws2).await {
        ServerMessage::AuthError { code, .. } => assert_eq!(code, "REGION_UNAVAILABLE"),
        other => panic!("expected AuthError(REGION_UNAVAILABLE), got {other:?}"),
    }

    // ResyncRequest on fenced region must close the stalled session rather than leaving it open silently
    let resync = ClientMessage::ResyncRequest {
        reason: "fenced_resync".into(),
        last_seen_revision: 0,
    };
    ws.send(Message::Text(serde_json::to_string(&resync).unwrap().into()))
        .await
        .unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match ws.next().await {
                None | Some(Ok(Message::Close(_))) | Some(Err(_)) => return true,
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .expect("expected session to close on fenced resync");
    assert!(closed);
}

#[tokio::test]
async fn test_gateway_closes_session_immediately_when_resync_worker_stopped() {
    let coordinator = Arc::new(RegionCoordinator::new());
    let region_id_uuid = Uuid::new_v4();
    let region_id = RegionId(region_id_uuid);

    coordinator
        .spawn_region_configured(
            region_id,
            1,
            ecs_components::grid::MapGrid::default_64x64(),
            55,
            None,
            None,
            Some(Duration::from_millis(20)),
        )
        .expect("spawn region");

    let state = Arc::new(
        GatewayState::default()
            .with_coordinator(coordinator.clone())
            .with_default_settlement_region(region_id_uuid),
    );
    let app = create_gateway_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });

    let actor_id = Uuid::new_v4();
    let ws_url = format!("ws://127.0.0.1:{}/ws", addr.port());
    let mut ws = connect_actor(&state, &ws_url, region_id_uuid, actor_id, Uuid::new_v4()).await;
    let _ = next_world_snapshot(&mut ws).await;

    // Stop the worker so its control channel closes (Ok(Err(_)) on replication_snapshot)
    coordinator.stop_region(region_id).expect("stop region");

    let resync = ClientMessage::ResyncRequest {
        reason: "worker_stopped".into(),
        last_seen_revision: 0,
    };
    ws.send(Message::Text(serde_json::to_string(&resync).unwrap().into()))
        .await
        .unwrap();

    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match ws.next().await {
                None | Some(Ok(Message::Close(_))) | Some(Err(_)) => return true,
                Some(Ok(Message::Text(txt))) => {
                    let msg: ServerMessage = serde_json::from_str(&txt).unwrap();
                    if matches!(msg, ServerMessage::ResyncRequired { .. }) {
                        panic!("must close session immediately on dead worker instead of sending ResyncRequired");
                    }
                }
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .expect("expected session to close immediately when worker stopped");
    assert!(closed);
}

type ClientSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_actor(
    state: &GatewayState,
    url: &str,
    region: Uuid,
    actor: Uuid,
    account: Uuid,
) -> ClientSocket {
    let (ticket, _) =
        state
            .ticket_store
            .issue_ticket(account, actor, region, Duration::from_secs(60));
    let (mut ws, _) = connect_async(url).await.unwrap();
    ws.send(Message::Text(
        serde_json::to_string(&ClientMessage::Auth { ticket })
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();
    assert!(
        matches!(recv(&mut ws).await, ServerMessage::AuthOk { actor_id, .. } if actor_id == actor)
    );
    ws
}

async fn recv(ws: &mut ClientSocket) -> ServerMessage {
    let frame = tokio::time::timeout(Duration::from_secs(4), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn next_world_snapshot(ws: &mut ClientSocket) -> Vec<shared_protocol::EntityStateWire> {
    match recv(ws).await {
        ServerMessage::WorldSnapshot { entities, .. } => entities,
        other => panic!("expected initial snapshot, got {other:?}"),
    }
}

async fn observe_position(ws: &mut ClientSocket, actor: Uuid, x: i32, stationary: Uuid) {
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            match recv(ws).await {
                ServerMessage::EntityLeave { entity_id } => assert_ne!(entity_id, stationary),
                ServerMessage::StateDelta { changed, .. }
                    if changed
                        .iter()
                        .any(|e| e.id == actor && e.x == x && e.y == 32) =>
                {
                    return;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("observers did not receive worker movement");
}
