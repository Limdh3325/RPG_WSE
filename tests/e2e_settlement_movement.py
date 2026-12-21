"""Run after cargo build -p game-server and npm install (apps/web-client).

Requires Playwright and a Chromium executable (CHROME_BIN or chromium on PATH).
Verifies M1-M3 through Vite dev proxy (/api and /ws -> game-server), Vue DOM,
and Phaser scene entity interpolation positions.
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import urlopen
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = ROOT / 'apps' / 'web-client'


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def wait_http_ok(proc, url, name):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and proc.poll() is None:
        try:
            with urlopen(url, timeout=0.5) as response:
                if response.status == 200:
                    return
        except (URLError, TimeoutError):
            time.sleep(0.15)
    raise AssertionError(f'{name} did not become ready at {url}')


def observe(page, url, actor, peer):
    frames = []
    page.on('websocket', lambda ws: ws.on('framereceived', lambda frame: frames.append(json.loads(frame))))
    page.goto(url)
    expect(page.locator('#phaser-container canvas')).to_be_visible()
    page.get_by_placeholder('Actor ID (UUID)').fill(actor)
    page.get_by_role('button', name='Connect', exact=True).click()
    expect(position(page, actor)).to_have_text('(32, 32)', timeout=10000)
    if peer:
        expect(position(page, peer)).to_be_visible()
    return frames


def position(page, actor):
    return page.locator('.entity-item').filter(has_text=actor).locator('.ent-pos')


def wait_scene_position(page, actor, expected_x, expected_y, timeout_s=12.0):
    deadline = time.monotonic() + timeout_s
    last = None
    while time.monotonic() < deadline:
        entities = page.evaluate('() => window.__WSE_DEBUG__ ? window.__WSE_DEBUG__.getSceneEntities() : {}')
        ent = entities.get(actor)
        last = ent
        if ent is not None:
            if (
                abs(ent['x'] - expected_x) < 0.1
                and abs(ent['y'] - expected_y) < 0.1
                and ent['targetX'] == expected_x
                and ent['targetY'] == expected_y
            ):
                return ent
        time.sleep(0.05)
    raise AssertionError(f'Phaser scene entity {actor} did not settle at ({expected_x}, {expected_y}); last={last}')


def scenario(vite_url, backend_url):
    actor_a, actor_b = str(uuid4()), str(uuid4())
    with urlopen(f'{vite_url}/api/v1/regions/default', timeout=2) as resp:
        default_region = json.loads(resp.read().decode())['region_id']

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROME_BIN') or shutil.which('chromium'))
        page_errors = []

        def attach_error_listeners(page):
            page.on('pageerror', lambda err: page_errors.append(f'pageerror: {err}'))
            page.on('console', lambda msg: page_errors.append(f'console.error: {msg.text}') if msg.type == 'error' else None)

        context_a, context_b = browser.new_context(), browser.new_context()
        a, b = context_a.new_page(), context_b.new_page()
        attach_error_listeners(a)
        attach_error_listeners(b)
        observe(a, vite_url, actor_a, None)
        observe(b, vite_url, actor_b, actor_a)
        expect(position(a, actor_b)).to_have_text('(32, 32)')
        wait_scene_position(a, actor_a, 32, 32)
        wait_scene_position(a, actor_b, 32, 32)
        wait_scene_position(b, actor_a, 32, 32)
        wait_scene_position(b, actor_b, 32, 32)

        a.get_by_role('button', name='Right →').click()
        for page in (a, b):
            expect(position(page, actor_a)).to_have_text('(42, 32)', timeout=12000)
            expect(position(page, actor_b)).to_have_text('(32, 32)')
            wait_scene_position(page, actor_a, 42, 32)
            wait_scene_position(page, actor_b, 32, 32)

        with urlopen(f'{backend_url}/api/v1/regions/{default_region}/status', timeout=2) as resp:
            status = json.loads(resp.read().decode())
            assert status['subscriber_count'] == 2, f'unexpected subscriber_count: {status}'
            assert status['last_tick'] > 0, f'unexpected last_tick: {status}'

        b.close()
        b = context_b.new_page()
        attach_error_listeners(b)
        frames = observe(b, vite_url, actor_b, actor_a)
        snapshot = next(frame['payload'] for frame in frames if frame['type'] == 'world_snapshot')
        assert [(e['x'], e['y']) for e in snapshot['entities'] if e['id'] == actor_a] == [(42, 32)]
        assert [(e['x'], e['y']) for e in snapshot['entities'] if e['id'] == actor_b] == [(32, 32)]
        wait_scene_position(b, actor_a, 42, 32)
        wait_scene_position(b, actor_b, 32, 32)

        a.get_by_role('button', name='← Left').click()
        expect(position(b, actor_a)).to_have_text('(32, 32)', timeout=12000)
        wait_scene_position(b, actor_a, 32, 32)
        wait_scene_position(a, actor_a, 32, 32)
        assert not page_errors, f'browser console/page errors detected: {page_errors}'
        print('M1–M3: Vite proxy + Chromium x2 + Phaser scene interpolation; A (32,32) -> (42,32) -> (32,32); B held (32,32); reconnect baseline matched')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        backend_port = free_port()
        vite_port = free_port()
        backend_url = f'http://127.0.0.1:{backend_port}'
        vite_url = f'http://127.0.0.1:{vite_port}'

        server_env = {**os.environ, 'WSE_HTTP_LISTEN': f'127.0.0.1:{backend_port}', 'PROLOGUE_DATA_DIR': tmp}
        server_env.pop('DATABASE_URL', None)
        server = subprocess.Popen(
            [str(ROOT / 'target/debug/game-server'), '--config', str(ROOT / 'schemas/config.example.toml')],
            cwd=ROOT,
            env=server_env,
        )

        vite_env = {
            **os.environ,
            'VITE_API_PROXY_TARGET': backend_url,
            'VITE_WS_PROXY_TARGET': f'ws://127.0.0.1:{backend_port}',
        }
        vite = subprocess.Popen(
            ['npm', 'run', 'dev', '--', '--port', str(vite_port), '--strictPort'],
            cwd=WEB_DIR,
            env=vite_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            wait_http_ok(server, f'{backend_url}/health/ready', 'game-server')
            wait_http_ok(vite, vite_url, 'vite-dev-server')
            scenario(vite_url, backend_url)
        finally:
            for proc in (vite, server):
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
