// scripts/ and tiki-head-gis, with stand-ins for GDAL, QGIS, PostgreSQL and the network.
//   node --test test/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { posix, sandbox } from './helpers/shell.mjs';

const PYTHON = execFileSync(posix ? 'python3' : 'python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim().replace(/\\/g, '/');

// Just enough of QGIS's Python: it writes down the project it is asked for.
const QGIS = `
import json, os
class Qgis:
    class FilePathType: Absolute = "absolute"
class QgsApplication:
    def __init__(self, args, gui): assert gui is False
    def initQgis(self): pass
    def exitQgis(self): pass
class QgsRectangle:
    def __init__(self): self.layers, self.scaled = [], None
    def combineExtentWith(self, other): self.layers.append(other)
    def scale(self, by): self.scaled = by
class QgsReferencedRectangle:
    def __init__(self, extent, crs): self.extent, self.crs = extent, crs
class QgsVectorLayer:
    def __init__(self, source, title, kind): self.source, self.title = source, title
    def isValid(self): return os.environ.get("BAD_LAYER", "?") not in self.source
    def renderer(self): return self
    def symbol(self): return self
    def setColor(self, colour): self.colour = colour
    def extent(self): return self.title
    def crs(self): return "EPSG:4326"
class QgsProject:
    one = None
    def __init__(self): self.d = {"layers": []}
    @classmethod
    def instance(cls):
        cls.one = cls.one or cls()
        return cls.one
    def setTitle(self, t): self.d["title"] = t
    def setBackgroundColor(self, c): self.d["background"] = c
    def setFilePathStorage(self, p): self.d["paths"] = p
    def addMapLayer(self, l): self.d["layers"].append([l.title, l.source, l.colour])
    def setCrs(self, c): self.d["crs"] = c
    def crs(self): return self.d["crs"]
    def viewSettings(self): return self
    def setDefaultViewExtent(self, r): self.d["view"] = [r.extent.layers, r.extent.scaled, r.crs]
    def write(self, out):
        if os.environ.get("NO_WRITE"): return False
        with open(out, "w") as f: json.dump(self.d, f)
        return True
`;

function bench(t) {
  const box = sandbox(t);
  box.stub('curl', 'while [ $# -gt 0 ]; do [ "$1" = -o ] && : >"$2"; shift; done');
  box.stub('ogr2ogr', `: >"${box.root}/usr/share/tiki-head/data/natural-earth.gpkg"`);
  box.stub('ogrinfo', 'echo "INFO: Open"; echo "1: coastline (Multi Line String)"');
  box.stub('python3', `exec "${PYTHON}" "$@"`);
  box.write('/py/qgis/__init__.py');
  box.write('/py/qgis/core.py', QGIS);
  box.write('/py/qgis/PyQt/__init__.py');
  box.write('/py/qgis/PyQt/QtGui.py', 'QColor = str\n');
  box.write('/usr/share/glib-2.0/schemas/other');
  return box;
}
const build = (box, env = {}) => box.run('scripts/build.sh', [], { env: { PYTHONPATH: box.at('/py'), ...env } });
const app = (box, ...ids) => ids.forEach((id) => box.write(`/usr/share/applications/${id}.desktop`));

test('the build makes one GeoPackage of five layers', (t) => {
  const box = bench(t);
  const { code, out, err } = build(box);
  assert.equal(code, 0, err);
  const names = ['admin_0_countries', 'populated_places_simple', 'coastline', 'lakes', 'rivers_lake_centerlines'];
  assert.deepEqual(box.calls('curl').map((c) => /https:\S+/.exec(c)[0]), ['cultural', 'cultural', 'physical', 'physical', 'physical']
    .map((kind, i) => `https://naciscdn.org/naturalearth/50m/${kind}/ne_50m_${names[i]}.zip`));
  const made = box.calls('ogr2ogr');
  assert.deepEqual(made.map((c) => /-nln (\S+)/.exec(c)[1]), names);
  assert.deepEqual(made.map((c) => c.includes('-update')), [false, true, true, true, true], 'the first makes the file, the rest add to it');
  assert.match(out, /^ {2}layer: coastline \(Multi Line String\)$/m);
});

test('data that does not download stops the build', (t) => {
  const box = bench(t);
  box.stub('curl', 'exit 22');
  assert.equal(build(box).code, 22);
  assert.deepEqual(box.calls('ogr2ogr'), []);
});

test('the sample project opens on the whole world, by absolute paths', (t) => {
  const box = bench(t);
  assert.match(build(box).out, /sample QGIS project .*world\.qgz/);
  const project = JSON.parse(box.read('/usr/share/tiki-head/data/world.qgz'));
  assert.equal(project.paths, 'absolute');
  assert.deepEqual(project.layers.map((l) => l[0]), ['Countries', 'Lakes', 'Rivers', 'Coastline', 'Places']);
  assert.ok(project.layers.every(([, source]) => source.startsWith(`${box.root}/usr/share/tiki-head/data/natural-earth.gpkg|layername=`)));
  assert.deepEqual(project.view, [['Countries', 'Lakes', 'Rivers', 'Coastline', 'Places'], 1.05, 'EPSG:4326']);
});

test('without a sample project the build goes on', (t) => {
  for (const [env, why] of [[{ BAD_LAYER: 'lakes' }, /cannot open lakes/], [{ NO_WRITE: '1' }, /cannot write the project/]]) {
    const box = bench(t);
    const { code, out, err } = build(box, env);
    assert.equal(code, 0);
    assert.match(err, why);
    assert.match(out, /no sample QGIS project/);
    assert.ok(box.has('/usr/share/glib-2.0/schemas/60_tiki-head.gschema.override'));
  }
});

test('the dock has the tools that are there, under the names they have', (t) => {
  const box = bench(t);
  app(box, 'org.qgis.qgis', 'qgis', 'org.gnome.Nautilus', 'org.gnome.Terminal', 'josm');
  assert.equal(build(box).code, 0);
  const dock = "['org.qgis.qgis.desktop', 'org.mozilla.firefox.desktop', 'org.gnome.Nautilus.desktop', 'org.gnome.Terminal.desktop', 'josm.desktop', 'com.visualstudio.code.desktop']";
  const part = (scope) => `[org.gnome.shell${scope}]\nfavorite-apps=${dock}\n\n[org.gnome.desktop.interface${scope}]\ncolor-scheme='prefer-dark'\n\n`;
  assert.equal(box.read('/usr/share/glib-2.0/schemas/60_tiki-head.gschema.override'), part('') + part(':ubuntu'));
});

// ---- the first boot: PostGIS

function database(t, { roles = '', ready = 3 } = {}) {
  const box = sandbox(t);
  box.stub('systemctl');
  box.stub('sleep');
  box.stub('getent', 'printf "%s\\n" root:x:0:0::/root:/bin/sh ann:x:1000:1000::/home/ann:/bin/sh bob:x:1001:1001::/home/bob:/bin/sh nobody:x:65534:65534::/:/bin/false');
  box.stub('runuser', '[ "$1 $2 $3" = "-u postgres --" ] || exit 98; shift 3; exec "$@"');
  box.stub('pg_isready', `[ "$(grep -c '^pg_isready' "${box.root}/calls")" -ge ${ready} ]`);
  box.stub('psql', `for who in ${roles}; do case "$*" in *"= '$who'") echo 1 ;; esac; done`);
  box.stub('createuser');
  box.stub('createdb');
  return box;
}

test('everyone who can log in gets a database with PostGIS', (t) => {
  const box = database(t);
  const { code, out } = box.run('scripts/first-boot.sh');
  assert.equal(code, 0);
  assert.equal(box.calls('systemctl')[0], 'systemctl enable --now postgresql.service');
  assert.equal(box.calls('sleep').length, 2, 'it waits until PostgreSQL answers');
  assert.deepEqual(box.calls('createuser'), ['createuser --createdb ann', 'createuser --createdb bob']);
  assert.deepEqual(box.calls('createdb'), ['createdb --owner ann ann', 'createdb --owner bob bob']);
  assert.deepEqual(box.calls('psql').filter((c) => c.includes('EXTENSION')).map((c) => /-d (\w+)/.exec(c)[1]), ['ann', 'bob']);
  assert.match(out, /PostGIS database 'bob' for bob/);
});

test('a role and database that are there are kept', (t) => {
  const box = database(t, { roles: 'ann' });
  assert.equal(box.run('scripts/first-boot.sh').code, 0);
  assert.deepEqual(box.calls('createuser'), ['createuser --createdb bob']);
  assert.deepEqual(box.calls('createdb'), ['createdb --owner bob bob']);
});

test('a PostgreSQL that never starts is reported', (t) => {
  const box = database(t, { ready: 1000 });
  const { code, err } = box.run('scripts/first-boot.sh');
  assert.equal(code, 1);
  assert.match(err, /PostgreSQL did not start/);
  assert.equal(box.calls('sleep').length, 89);
  assert.deepEqual(box.calls('createuser'), []);
});

// ---- the first login

test('the first login makes a GIS folder, once', (t) => {
  const box = sandbox(t);
  box.copy('files/README.md', '/usr/share/tiki-head/README.md');
  box.write('/usr/share/tiki-head/data/world.qgz', 'sample');
  assert.equal(box.run('scripts/first-login.sh').code, 0);
  assert.equal(box.read('/home/GIS/README.md'), box.read('/usr/share/tiki-head/README.md'));
  assert.equal(box.read('/home/GIS/Projects/World.qgz'), 'sample');
  assert.equal(box.read('/home/GIS/Sample data/world.qgz'), 'sample');
  box.write('/home/GIS/README.md', 'mine');
  box.write('/home/GIS/Projects/World.qgz', 'mine');
  assert.equal(box.run('scripts/first-login.sh').code, 0);
  assert.deepEqual([box.read('/home/GIS/README.md'), box.read('/home/GIS/Projects/World.qgz')], ['mine', 'mine']);
  assert.match(box.read('/home/.config/gtk-3.0/bookmarks'), /^file:\/\/\S*\/home\/GIS GIS\n$/, 'bookmarked once');
});

test('the first login works without a sample project', (t) => {
  const box = sandbox(t);
  box.write('/usr/share/tiki-head/README.md', 'guide');
  box.write('/usr/share/tiki-head/data/natural-earth.gpkg');
  assert.equal(box.run('scripts/first-login.sh').code, 0);
  assert.equal(box.has('/home/GIS/Projects/World.qgz'), false);
});

// ---- tiki-head-gis

test('tiki-head-gis lists the tools and says how PostGIS is', (t) => {
  const box = sandbox(t);
  box.stub('dpkg-query', 'case "$4" in qgis) printf 3.44.1 ;; *) exit 1 ;; esac'.replace('$4', '$3'));
  box.stub('gdalinfo', 'echo "GDAL 3.11.4, released 2026/01/01"');
  box.stub('python3', 'echo 1.1.1');
  box.stub('psql');
  const { code, out } = box.run('files/tiki-head-gis');
  assert.equal(code, 0);
  assert.match(out, /^ {2}QGIS {11}3\.44\.1$/m);
  assert.match(out, /^ {2}GRASS {10}not installed$/m);
  assert.match(out, /^ {2}GDAL {11}3\.11\.4$/m);
  assert.match(out, /^ {2}GeoPandas {6}1\.1\.1$/m);
  assert.match(out, /PostGIS is ready/);
  box.stub('psql', 'exit 2');
  box.stub('python3', 'exit 1');
  const live = box.run('files/tiki-head-gis').out;
  assert.match(live, /not in the live session/);
  assert.match(live, /GeoPandas {6}not installed/);
});

test('tiki-head-gis sample opens your own copy of the map, else the shared one', (t) => {
  const box = sandbox(t);
  box.stub('qgis');
  box.run('files/tiki-head-gis', ['sample']);
  box.write('/home/GIS/Projects/World.qgz');
  box.run('files/tiki-head-gis', ['sample']);
  assert.deepEqual(box.calls().map(box.plain), ['qgis /usr/share/tiki-head/data/world.qgz', 'qgis /home/GIS/Projects/World.qgz']);
});
