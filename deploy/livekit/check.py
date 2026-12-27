"""Offline config checks. Requires Python 3, PyYAML, Bash and OpenSSL."""
import re
import stat
import subprocess
import tempfile
from pathlib import Path
import yaml

script = Path(__file__).with_name("setup.sh")
subprocess.run(["bash", "-n", script], check=True)
with tempfile.TemporaryDirectory() as tmp:
    def render(domain):
        import os
        return subprocess.run(["bash", script, domain, "--render-only"],
                              env={**os.environ, "TMPDIR": tmp},
                              capture_output=True, text=True)

    for value in ("", "https://example.org", "a.org/path", "a.org\nlocalhost", "127.0.0.1"):
        assert render(value).returncode == 2
    keys = set()
    for _ in range(2):
        result = render("media.example.org")
        assert result.returncode == 0, result.stderr
        folder = Path(result.stdout.strip())
        config = folder / "livekit.yaml"
        assert stat.S_IMODE(config.stat().st_mode) == 0o600
        data = yaml.safe_load(config.read_text())
        assert data["port"] == 7880 and data["rtc"]["udp_port"] == 7882
        assert data["room"]["max_participants"] == 31
        [(key, secret)] = data["keys"].items()
        assert re.fullmatch(r"MK[0-9a-f]{24}", key)
        assert re.fullmatch(r"[0-9a-f]{64}", secret)
        keys.add(secret)
        proxy = (folder / "Caddyfile").read_text()
        assert "media.example.org {" in proxy and "127.0.0.1:7880" in proxy
        assert secret not in result.stdout + result.stderr + proxy
    assert len(keys) == 2
print("Offline LiveKit configuration checks passed")
