"""Check the actual packaged reader, development, and private entry points."""
import os
from pathlib import Path
from zipfile import ZipFile

jar = Path(os.environ.get("READER_TEST_JAR", Path(__file__).resolve().parents[1]/"target/reader-platform-0.1.0.jar"))
with ZipFile(jar) as artifact:
    root = "BOOT-INF/classes/"
    for name in artifact.namelist():
        if not name.startswith((root+"static/",root+"reader-web/")):
            continue
        assert not name.endswith(("/console.js","/console.css","/AdminDesk.jsx")), name
        if name.endswith((".js",".css",".html",".map")):
            data = artifact.read(name)
            for marker in (b"/admin/action",b"/admin/membership",b"reader-management",b"admin-pending:",
                           b".desk-tabs",b".desk-result",b"/console/"):
                assert marker not in data, (name,marker)
    for file in ("local-ui/home.js","local-ui/library.js","private-ui/console.js"):
        data = artifact.read(root+file)
        assert b"/admin/action" in data and b"reader-management" in data, file
    for file in ("local-ui/account.css","private-ui/console.css"):
        assert b".desk-tabs" in artifact.read(root+file)
    private = artifact.read(root+"private-ui/console.js")
    assert b"/admin/membership" in private and b"/me/security" not in private
    assert b"/console/console.js" in artifact.read(root+"private-ui/index.html")
    print("Packaged public assets exclude the desk. Private and local bundles are separate.")
