"""Rubato atomic `.pscribe` project storage and workspace library."""

from .library import (
    InvalidProjectIdError,
    ProjectLibrary,
    ProjectNotFoundError,
    TakeNotFoundError,
    default_data_dir,
    default_sample_fixture_dir,
    validate_project_id,
)
from .pscribe import (
    PscribeFormatError,
    append_command_log,
    atomic_write_bytes,
    atomic_write_text,
    export_pscribe_zip,
    import_pscribe_zip,
    read_command_log,
    read_pscribe_dir,
    utc_now_iso,
    write_pscribe_dir,
)

__all__ = [
    "InvalidProjectIdError",
    "ProjectLibrary",
    "ProjectNotFoundError",
    "PscribeFormatError",
    "TakeNotFoundError",
    "append_command_log",
    "atomic_write_bytes",
    "atomic_write_text",
    "default_data_dir",
    "default_sample_fixture_dir",
    "export_pscribe_zip",
    "import_pscribe_zip",
    "read_command_log",
    "read_pscribe_dir",
    "utc_now_iso",
    "validate_project_id",
    "write_pscribe_dir",
]
