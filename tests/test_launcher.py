"""The files people double-click to open the merge page. Needs only Python.

    python3 tests/test_launcher.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent.parent
WINDOWS = os.name == "nt"
NAME = "Merge chat exports.cmd" if WINDOWS else "Merge chat exports.command"


class Launcher(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sb-launch-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.folder = self.tmp / "my tool & (copy) 100% it's"  # names people really have
        self.folder.mkdir()
        shutil.copy2(TOOL / NAME, self.folder)

    def open(self, *args, **env):
        # Started from another folder, as a double-click may be. No keys are pressed: a "press any key" ends by itself.
        file = str(self.folder / NAME)
        run = f'cmd /d /s /c ""{file}" {" ".join(args)}"' if WINDOWS else ["bash", file, *args]
        r = subprocess.run(run, cwd=self.tmp, env={**os.environ, **env}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        return r.returncode, r.stdout.decode("utf-8", "replace")

    def with_tool(self):
        for f in ("merge.py", "merge_ui.py", "viewer-template.html"):
            shutil.copy2(TOOL / f, self.folder)

    def test_it_opens_the_merge_page_from_any_folder(self):
        self.with_tool()
        code, said = self.open("--help")
        self.assertEqual(code, 0, said)
        self.assertIn("--no-browser", said)

    @unittest.skipUnless(WINDOWS, "the Windows file only")
    def test_it_says_what_is_missing(self):
        code, said = self.open("--help")
        self.assertEqual(code, 1)
        self.assertIn("extract the whole folder", said)
        self.with_tool()
        code, said = self.open("--help", PATH=str(Path(os.environ["SystemRoot"]) / "System32"))
        self.assertEqual(code, 1)
        self.assertIn("python.org", said)

    @unittest.skipUnless(WINDOWS, "the Windows file only")
    def test_it_passes_over_a_python_that_does_not_run(self):
        self.with_tool()
        fake = self.tmp / "store"
        fake.mkdir()
        (fake / "py.cmd").write_text("@exit /b 9009\r\n", encoding="ascii")  # as the shortcut to the Microsoft Store does
        code, said = self.open("--help", PATH=os.pathsep.join([str(fake), str(Path(sys.executable).parent), str(Path(os.environ["SystemRoot"]) / "System32")]))
        self.assertEqual(code, 0, said)


if __name__ == "__main__":
    unittest.main()
