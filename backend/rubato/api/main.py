"""CLI entry point for launching the Rubato local FastAPI backend."""

from __future__ import annotations

import uvicorn

from .app import create_app
from .config import RubatoSettings


def main() -> None:
    settings = RubatoSettings.from_env()
    app = create_app(settings=settings)
    print(f"Rubato Studio API listening on http://{settings.host}:{settings.port}")
    print(f"Workspace directory: {settings.data_dir}")
    if settings.auth_enabled:
        print(f"Ephemeral bearer token: {settings.auth_token}")
    else:
        print("Authentication disabled (RUBATO_DISABLE_AUTH=1)")
    uvicorn.run(app, host=settings.host, port=settings.port)


if __name__ == "__main__":
    main()
