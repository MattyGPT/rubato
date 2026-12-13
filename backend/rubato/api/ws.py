"""WebSocket event hub for live studio telemetry, job progress, and project sync."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from typing import Any

from fastapi import WebSocket

from rubato.schema import WsEventEnvelope
from rubato.storage import utc_now_iso


class ProjectEventHub:
    """Manages per-project WebSocket subscribers and event broadcasts."""

    def __init__(self) -> None:
        self._connections: dict[str, set[WebSocket]] = defaultdict(set)
        self._lock = asyncio.Lock()

    async def connect(self, project_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        async with self._lock:
            self._connections[project_id].add(websocket)

    async def disconnect(self, project_id: str, websocket: WebSocket) -> None:
        async with self._lock:
            conns = self._connections.get(project_id)
            if conns is not None:
                conns.discard(websocket)
                if not conns:
                    self._connections.pop(project_id, None)

    async def broadcast(
        self,
        project_id: str,
        event: str,
        data: dict[str, Any] | None = None,
    ) -> int:
        """Broadcast a typed `WsEventEnvelope` to all clients subscribed to `project_id`."""
        envelope = WsEventEnvelope(
            event=event,
            project_id=project_id,
            timestamp_iso=utc_now_iso(),
            data=data or {},
        )
        payload = envelope.model_dump_json()

        async with self._lock:
            targets = list(self._connections.get(project_id, ()))

        stale: list[WebSocket] = []
        sent = 0
        for ws in targets:
            try:
                await ws.send_text(payload)
                sent += 1
            except Exception:
                stale.append(ws)

        if stale:
            async with self._lock:
                conns = self._connections.get(project_id)
                if conns is not None:
                    for ws in stale:
                        conns.discard(ws)
                    if not conns:
                        self._connections.pop(project_id, None)
        return sent

    def connection_count(self, project_id: str | None = None) -> int:
        if project_id is not None:
            return len(self._connections.get(project_id, ()))
        return sum(len(v) for v in self._connections.values())
