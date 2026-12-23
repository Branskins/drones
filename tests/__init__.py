"""Every test run starts with fake credentials and no network.

This runs before any test module, including under a bare
`python -m unittest`, so a real .env next to the code is never used.
"""

import os
import socket
from pathlib import Path

for _line in (Path(__file__).parent / 'fake.env').read_text().splitlines():
    if _line and not _line.startswith('#'):
        _key, _, _value = _line.partition('=')
        os.environ[_key] = _value


def _no_network(*args, **kwargs):
    raise RuntimeError('tests must not open network connections')


socket.socket.connect = _no_network
socket.socket.connect_ex = _no_network
socket.getaddrinfo = _no_network
