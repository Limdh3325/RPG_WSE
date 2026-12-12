"""Run after cargo build -p game-server and npm run build (apps/web-client).

Requires Playwright and a Chromium executable (CHROME_BIN or chromium on PATH).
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


def wait_ready(server, url):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and server.poll() is None:
        try:
            with urlopen(url + '/health/ready', timeout=0.5) as response:
                if response.status == 200:
                    return
        except (URLError, TimeoutError):
            time.sleep(0.1)
    raise AssertionError('game-server did not become ready')


def observe(page, url, actor, peer):
    frames = []
    page.on('websocket', lambda ws: ws.on('framereceived', lambda frame: frames.append(json.loads(frame))))
    page.goto(url)
    expect(page.locator('#phaser-container canvas')).to_be_visible()
    page.get_by_placeholder('Actor ID (UUID)').fill(actor)
    page.get_by_role('button', name='Connect', exact=True).click()
    expect(position(page, actor)).to_have_text('(32, 32)', timeout=8000)
    if peer:
        expect(position(page, peer)).to_be_visible()
    return frames


def position(page, actor):
    return page.locator('.entity-item').filter(has_text=actor).locator('.ent-pos')


def scenario(url):
    actor_a, actor_b = str(uuid4()), str(uuid4())
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROME_BIN') or shutil.which('chromium'))
        context_a, context_b = browser.new_context(), browser.new_context()
        a, b = context_a.new_page(), context_b.new_page()
        observe(a, url, actor_a, None)
        observe(b, url, actor_b, actor_a)
        expect(position(a, actor_b)).to_have_text('(32, 32)')
        a.get_by_role('button', name='Right →').click()
        for page in (a, b):
            expect(position(page, actor_a)).to_have_text('(42, 32)', timeout=12000)
            expect(position(page, actor_b)).to_have_text('(32, 32)')
        b.close()
        b = context_b.new_page()
        frames = observe(b, url, actor_b, actor_a)
        snapshot = next(frame['payload'] for frame in frames if frame['type'] == 'world_snapshot')
        assert [(e['x'], e['y']) for e in snapshot['entities'] if e['id'] == actor_a] == [(42, 32)]
        assert [(e['x'], e['y']) for e in snapshot['entities'] if e['id'] == actor_b] == [(32, 32)]
        a.get_by_role('button', name='← Left').click()
        expect(position(b, actor_a)).to_have_text('(32, 32)', timeout=12000)
        print('M1–M3: Chromium x2; A (32,32) -> (42,32) -> (32,32); B held (32,32); reconnect baseline matched')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        url = f'http://127.0.0.1:{port}'
        env = {**os.environ, 'WSE_HTTP_LISTEN': f'127.0.0.1:{port}', 'PROLOGUE_DATA_DIR': tmp}
        env.pop('DATABASE_URL', None)
        server = subprocess.Popen([str(ROOT / 'target/debug/game-server'), '--config', str(ROOT / 'schemas/config.example.toml')], cwd=ROOT, env=env)
        try:
            wait_ready(server, url)
            scenario(url)
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
