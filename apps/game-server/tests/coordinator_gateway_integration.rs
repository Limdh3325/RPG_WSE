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
            target_x: 33_000,
            target_y: 32_000,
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
            target_x: 34_000,
            target_y: 32_000,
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
                target_y: 32_000,
            },
        };
        Message::Text(serde_json::to_string(&command).unwrap().into())
    };
    ws.send(move_to(15_000)).await.unwrap();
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
    ws.send(move_to(32_000)).await.unwrap();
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
