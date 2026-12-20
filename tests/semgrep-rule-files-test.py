"""Exercise YAML selection against a disposable upstream Git repository."""

import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
from unittest import TestCase, main
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/semgrep-rule-files.py"
spec = importlib.util.spec_from_file_location("semgrep_rule_files", SCRIPT)
rules = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rules)


class RuleFiles(TestCase):
    def test_only_requested_regular_yaml_is_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            upstream = Path(tmp) / "upstream"
            upstream.mkdir()
            git_env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
            git_env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)

            def git(*args):
                return subprocess.check_output(["git", "-C", str(upstream), *args], env=git_env).decode().strip()

            git("init", "-q")
            git("config", "uploadpack.allowFilter", "true")
            git("config", "uploadpack.allowAnySHA1InWant", "true")
            (upstream / "check.yaml").write_text("rules: []\n")
            (upstream / "unselected.yaml").write_text("rules: [] # unused\n")
            (upstream / "fixture.py").write_text("# harmless test fixture\n")
            (upstream / "link.yaml").symlink_to("fixture.py")
            git("add", ".")
            git("-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-qm", "fixture tree")
            commit = git("rev-parse", "HEAD")

            with patch.object(rules, "UPSTREAM", upstream.as_uri()):
                out = Path(tmp) / "rules"
                rules.load_files(commit, out, ["check.yaml"])
                self.assertEqual([p.name for p in out.iterdir()], ["check.yaml"])
                self.assertEqual((out / "check.yaml").read_text(), "rules: []\n")
                for path in ("fixture.py", "link.yaml", "missing.yaml"):
                    with self.subTest(path=path), self.assertRaises(ValueError):
                        rules.load_files(commit, Path(tmp) / "invalid", [path])
                self.assertFalse((Path(tmp) / "invalid").exists())
                git("config", "uploadpack.allowFilter", "false")
                with self.assertRaisesRegex(ValueError, "does not advertise filtered"):
                    rules.load_files(commit, Path(tmp) / "unfiltered", ["check.yaml"])
                self.assertFalse((Path(tmp) / "unfiltered").exists())


if __name__ == "__main__":
    main()
